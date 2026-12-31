//go:build windows

// Command devtool runs the local Event Center development session.
// Go, Bun, and watchexec come from mise. Docker is the only external tool.
package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	containerName = "event-center-dev-pg"
	volumeName    = "event-center-dev-pgdata"
	postgresImage = "postgres:18-alpine"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "supervise":
		err = supervise()
	case "postgres":
		err = ensurePostgres()
	case "port":
		if len(os.Args) != 4 {
			usage()
			os.Exit(2)
		}
		err = requirePort(os.Args[2], os.Args[3])
	case "print-env":
		err = printEnv()
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: devtool <supervise|postgres|port PORT LABEL|print-env>")
}

func supervise() error {
	if err := requirePort("8080", "API"); err != nil {
		return err
	}
	if err := requirePort("5173", "Web Admin"); err != nil {
		return err
	}
	if err := ensurePostgres(); err != nil {
		return err
	}
	defer stopPostgres()

	env, err := sessionEnv()
	if err != nil {
		return err
	}
	root, err := moduleRoot()
	if err != nil {
		return err
	}

	watchexec, err := exec.LookPath("watchexec")
	if err != nil {
		return fmt.Errorf("watchexec is not on PATH; run mise install in event-center")
	}
	bun, err := exec.LookPath("bun")
	if err != nil {
		return fmt.Errorf("bun is not on PATH; run mise install in event-center")
	}
	goTool, err := exec.LookPath("go")
	if err != nil {
		return fmt.Errorf("go is not on PATH; run mise install in event-center")
	}
	versionRaw, err := os.ReadFile(filepath.Join(root, "version.txt"))
	if err != nil {
		return fmt.Errorf("read version.txt: %w", err)
	}
	ldflags := "-X github.com/czllo/event-center/server/internal/buildinfo.Version=" + strings.TrimSpace(string(versionRaw))

	api := exec.Command(watchexec,
		"--restart", "--stop-timeout", "5s",
		"--watch", filepath.Join(root, "server"),
		"--exts", "go,sql,mod,sum",
		"--workdir", filepath.Join(root, "server"),
		"--", goTool, "run", "-ldflags", ldflags, "./cmd/event-center")
	api.Dir = root
	api.Env = append(os.Environ(), env...)
	api.Stdout = os.Stdout
	api.Stderr = os.Stderr

	web := exec.Command(bun, "run", "dev", "--", "--host", "127.0.0.1", "--strict-port")
	web.Dir = filepath.Join(root, "web")
	web.Stdout = os.Stdout
	web.Stderr = os.Stderr

	if err := api.Start(); err != nil {
		return fmt.Errorf("start API watcher: %w", err)
	}
	if err := web.Start(); err != nil {
		killTree(api.Process.Pid)
		_ = api.Wait()
		return fmt.Errorf("start Web Admin: %w", err)
	}

	fmt.Fprintln(os.Stderr, "event-center dev: API http://127.0.0.1:8080")
	fmt.Fprintln(os.Stderr, "event-center dev: Web Admin http://127.0.0.1:5173")
	fmt.Fprintln(os.Stderr, "event-center dev: stop this command to stop the API, Web Admin, and database")

	done := make(chan error, 2)
	go func() { done <- api.Wait() }()
	go func() { done <- web.Wait() }()

	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM)
	parent := os.Getppid()

	stopChildren := func() {
		if api.Process != nil {
			killTree(api.Process.Pid)
		}
		if web.Process != nil {
			killTree(web.Process.Pid)
		}
	}
	defer stopChildren()

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-sigs:
			fmt.Fprintln(os.Stderr, "event-center dev: stopping")
			return nil
		case err := <-done:
			select {
			case <-sigs:
				fmt.Fprintln(os.Stderr, "event-center dev: stopping")
				return nil
			default:
			}
			if err != nil {
				return fmt.Errorf("dev process exited: %w", err)
			}
			return errors.New("dev process exited")
		case <-ticker.C:
			if !processAlive(parent) {
				fmt.Fprintln(os.Stderr, "event-center dev: stopping")
				return nil
			}
		}
	}
}

func requirePort(port, label string) error {
	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		var errno syscall.Errno
		if errors.As(err, &errno) && (errno == syscall.EADDRINUSE || errno == 10048) {
			return fmt.Errorf("%s port %s is already in use. Stop that process, then run mise run dev again", label, port)
		}
		return fmt.Errorf("check %s port %s: %w", label, port, err)
	}
	_ = ln.Close()
	return nil
}

func ensurePostgres() error {
	if _, err := exec.LookPath("docker"); err != nil {
		return errors.New("docker is required to run the dev database")
	}
	if err := docker("info"); err != nil {
		return errors.New("Docker is not available. Start Docker and run mise run dev again")
	}
	if !containerExists() {
		if volumeExists() {
			return fmt.Errorf("volume %s exists, but container %s does not\nRefusing to create a container because its password may not match the existing data.\nRestore %s with the original settings, or remove the volume yourself if the data can be discarded", volumeName, containerName, containerName)
		}
		password, err := randomPassword()
		if err != nil {
			return err
		}
		cmd := exec.Command("docker", "create",
			"--name", containerName,
			"-p", "127.0.0.1:5432:5432",
			"-v", volumeName+":/var/lib/postgresql",
			"-e", "POSTGRES_DB=eventcenter",
			"-e", "POSTGRES_USER=eventcenter",
			"-e", "POSTGRES_PASSWORD",
			postgresImage)
		cmd.Env = append(os.Environ(), "POSTGRES_PASSWORD="+password)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("create dev database: %w", err)
		}
	}
	running, err := dockerOutput("inspect", "-f", "{{.State.Running}}", containerName)
	if err != nil {
		return err
	}
	if strings.TrimSpace(running) != "true" {
		if err := docker("start", containerName); err != nil {
			return fmt.Errorf("start dev database: %w", err)
		}
	}
	published, err := dockerOutput("port", containerName, "5432/tcp")
	if err != nil {
		return fmt.Errorf("dev database %s must be published on 127.0.0.1:5432", containerName)
	}
	ok := false
	for _, line := range strings.Split(published, "\n") {
		if strings.TrimSpace(line) == "127.0.0.1:5432" {
			ok = true
		}
	}
	if !ok {
		return fmt.Errorf("dev database %s must be published on 127.0.0.1:5432", containerName)
	}
	for range 30 {
		if err := docker("exec", containerName, "pg_isready", "-U", "eventcenter", "-d", "eventcenter"); err == nil {
			return nil
		}
		time.Sleep(time.Second)
	}
	return fmt.Errorf("PostgreSQL in %s did not become ready", containerName)
}

func stopPostgres() {
	_ = docker("stop", "-t", "10", containerName)
}

func printEnv() error {
	values, err := sessionEnv()
	if err != nil {
		return err
	}
	for _, item := range values {
		key, value, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		fmt.Printf("export %s='%s'\n", key, strings.ReplaceAll(value, "'", "'\\''"))
	}
	return nil
}

func sessionEnv() ([]string, error) {
	if !containerExists() {
		return nil, fmt.Errorf("dev database container %s does not exist. Run: mise run dev:db", containerName)
	}
	password, err := dockerOutput("exec", containerName, "printenv", "POSTGRES_PASSWORD")
	if err != nil {
		return nil, fmt.Errorf("dev database password is unavailable from %s", containerName)
	}
	password = strings.TrimSpace(password)
	if password == "" {
		return nil, fmt.Errorf("dev database password is unavailable from %s", containerName)
	}
	key, err := masterKey()
	if err != nil {
		return nil, err
	}
	return []string{
		"EVENT_CENTER_DATABASE_URL=postgres://eventcenter:" + url.PathEscape(password) + "@127.0.0.1:5432/eventcenter?sslmode=disable",
		"EVENT_CENTER_ENV=development",
		"EVENT_CENTER_HTTP_ADDR=127.0.0.1:8080",
		"EVENT_CENTER_PUBLIC_BASE_URL=http://127.0.0.1:5173",
		"EVENT_CENTER_WEBAUTHN_RP_ID=127.0.0.1",
		"EVENT_CENTER_WEBAUTHN_RP_ORIGINS=http://127.0.0.1:5173",
		"EVENT_CENTER_MASTER_KEY=" + key,
	}, nil
}

func masterKey() (string, error) {
	keyDir, err := keyDir()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(keyDir, 0o700); err != nil {
		return "", err
	}
	id, err := dockerOutput("inspect", "-f", "{{.Id}}", containerName)
	if err != nil {
		return "", err
	}
	id = strings.TrimSpace(id)
	short := id
	if len(short) > 12 {
		short = short[:12]
	}
	path := ""
	for _, candidate := range []string{
		filepath.Join(keyDir, short+".master.dpapi"),
		filepath.Join(keyDir, "master.dpapi"),
	} {
		if _, err := os.Stat(candidate); err == nil {
			path = candidate
			break
		}
	}
	if path == "" {
		matches, _ := filepath.Glob(filepath.Join(keyDir, "*.master.dpapi"))
		switch len(matches) {
		case 1:
			path = matches[0]
		case 0:
			relation, err := dockerOutput("exec", containerName, "psql", "-U", "eventcenter", "-d", "eventcenter", "-tAc", "SELECT COALESCE(to_regclass('public.admin_users')::text, '')")
			if err != nil {
				return "", err
			}
			if strings.TrimSpace(relation) != "" {
				return "", fmt.Errorf("this dev database already has data, but no master key was found in %s", keyDir)
			}
			path = filepath.Join(keyDir, "master.dpapi")
			raw := make([]byte, 32)
			if _, err := rand.Read(raw); err != nil {
				return "", err
			}
			protected, err := protect(raw)
			if err != nil {
				return "", fmt.Errorf("create dev master key: %w", err)
			}
			if err := os.WriteFile(path, protected, 0o600); err != nil {
				return "", err
			}
			return base64.StdEncoding.EncodeToString(raw), nil
		default:
			return "", fmt.Errorf("several dev master keys exist in %s. Keep one *.master.dpapi", keyDir)
		}
	}
	protected, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	raw, err := unprotect(protected)
	if err != nil {
		return "", fmt.Errorf("could not load the dev master key: %w", err)
	}
	if len(raw) != 32 {
		return "", errors.New("could not load the dev master key")
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

func keyDir() (string, error) {
	root := os.Getenv("LOCALAPPDATA")
	if root == "" {
		return "", errors.New("LOCALAPPDATA is not set")
	}
	return filepath.Join(root, "EventCenter", "dev"), nil
}

func randomPassword() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(buf), nil
}

func moduleRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "mise.toml")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("mise.toml was not found")
		}
		dir = parent
	}
}

func containerExists() bool {
	return docker("container", "inspect", containerName) == nil
}

func volumeExists() bool {
	return docker("volume", "inspect", volumeName) == nil
}

func docker(args ...string) error {
	cmd := exec.Command("docker", args...)
	cmd.Stdout = io.Discard
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			return err
		}
		return fmt.Errorf("docker %s: %s", strings.Join(args, " "), msg)
	}
	return nil
}

func dockerOutput(args ...string) (string, error) {
	cmd := exec.Command("docker", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			return "", err
		}
		return "", fmt.Errorf("%w: %s", err, msg)
	}
	return stdout.String(), nil
}

func protect(plain []byte) ([]byte, error) {
	in := blob(plain)
	var out windows.DataBlob
	if err := windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, err
	}
	return blobBytes(out), nil
}

func unprotect(protected []byte) ([]byte, error) {
	in := blob(protected)
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, err
	}
	return blobBytes(out), nil
}

func blob(b []byte) windows.DataBlob {
	if len(b) == 0 {
		return windows.DataBlob{}
	}
	return windows.DataBlob{Size: uint32(len(b)), Data: &b[0]}
}

func blobBytes(b windows.DataBlob) []byte {
	if b.Data == nil || b.Size == 0 {
		return nil
	}
	defer windows.LocalFree(windows.Handle(uintptr(unsafe.Pointer(b.Data))))
	return append([]byte(nil), unsafe.Slice(b.Data, b.Size)...)
}

func killTree(pid int) {
	if pid <= 0 {
		return
	}
	ids := []uint32{uint32(pid)}
	ids = append(ids, descendantPIDs(uint32(pid))...)
	for i := len(ids) - 1; i >= 0; i-- {
		terminate(ids[i])
	}
}

func descendantPIDs(root uint32) []uint32 {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return nil
	}
	children := map[uint32][]uint32{}
	for {
		children[entry.ParentProcessID] = append(children[entry.ParentProcessID], entry.ProcessID)
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	var out []uint32
	var walk func(uint32)
	walk = func(pid uint32) {
		for _, child := range children[pid] {
			out = append(out, child)
			walk(child)
		}
	}
	walk(root)
	return out
}

func terminate(pid uint32) {
	handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(handle)
	_ = windows.TerminateProcess(handle, 1)
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)
	return true
}
