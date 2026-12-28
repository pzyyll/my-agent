package httpapi

import "github.com/gin-gonic/gin"

// registerRoutes is where the generated strict server is mounted (filled in with the versioned API).
func registerRoutes(_ *gin.Engine, _ Dependencies) {}

func writeProblem(c *gin.Context, status int, typ, title, detail string) {
	c.Header("Content-Type", "application/problem+json")
	c.JSON(status, gin.H{"type": "about:blank#" + typ, "title": title, "status": status, "detail": detail})
}
