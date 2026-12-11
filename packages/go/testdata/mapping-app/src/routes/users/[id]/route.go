package usersapi

import (
	"embed"
	"fmt"
	"net/http"
	"strings"

	"fixture.example/mapping-app/internal/guard"
	"fixture.example/mapping-app/src/internal/audit"
	"fixture.example/workspace-label"
)

//go:embed assets/schema.json
var schema embed.FS

func GET(w http.ResponseWriter, r *http.Request) {
	data, err := schema.ReadFile("assets/schema.json")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	id := r.PathValue("id")
	if id == "" {
		id = strings.TrimPrefix(r.URL.Path, "/users/")
	}
	fmt.Fprintf(w, "id=%s;helper=%s;guard=%s;audit=%s;workspace=%s;schema=%s;platform=%s",
		id, helperLabel(), guard.Label(), audit.Label(), workspacelabel.Label(), data, platformLabel())
}

func HEAD(w http.ResponseWriter, r *http.Request)    { GET(w, r) }
func OPTIONS(w http.ResponseWriter, r *http.Request) { GET(w, r) }
func POST(w http.ResponseWriter, r *http.Request)    { GET(w, r) }
