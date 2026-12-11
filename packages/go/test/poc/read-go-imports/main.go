package main

import (
	"encoding/json"
	"go/parser"
	"go/token"
	"log"
	"os"
	"strconv"
)

func main() {
	imports := make(map[string][]string)
	for _, source := range os.Args[2:] {
		file, err := parser.ParseFile(token.NewFileSet(), source, nil, parser.ImportsOnly)
		if err != nil {
			log.Fatal(err)
		}
		for _, spec := range file.Imports {
			path, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				log.Fatal(err)
			}
			imports[source] = append(imports[source], path)
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(imports); err != nil {
		log.Fatal(err)
	}
}
