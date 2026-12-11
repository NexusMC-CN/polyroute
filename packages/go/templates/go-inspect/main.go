package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"log"
	"os"
	"slices"
	"strconv"
)

type result struct {
	PackageName string              `json:"packageName"`
	Imports     map[string][]string `json:"imports"`
	Methods     []string            `json:"methods"`
}

func main() {
	output := result{Imports: make(map[string][]string)}
	routeSource := os.Args[len(os.Args)-1]
	seenMethods := make(map[string]bool)
	for _, source := range os.Args[2:] {
		file, err := parser.ParseFile(token.NewFileSet(), source, nil, parser.ParseComments)
		if err != nil {
			log.Fatal(err)
		}
		if output.PackageName == "" {
			output.PackageName = file.Name.Name
		}
		for _, spec := range file.Imports {
			path, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				log.Fatal(err)
			}
			output.Imports[source] = append(output.Imports[source], path)
		}
		if source == routeSource {
			for _, declaration := range file.Decls {
				function, ok := declaration.(*ast.FuncDecl)
				if !ok || function.Recv != nil || !ast.IsExported(function.Name.Name) || function.Type.Params == nil || len(function.Type.Params.List) != 2 {
					continue
				}
				if len(function.Type.Params.List[0].Names) > 1 || len(function.Type.Params.List[1].Names) > 1 {
					continue
				}
				first, firstOK := function.Type.Params.List[0].Type.(*ast.SelectorExpr)
				second, secondOK := function.Type.Params.List[1].Type.(*ast.StarExpr)
				if !firstOK || first.Sel.Name != "ResponseWriter" || !isHTTP(first.X) || !secondOK {
					continue
				}
				request, requestOK := second.X.(*ast.SelectorExpr)
				if !requestOK || request.Sel.Name != "Request" || !isHTTP(request.X) {
					continue
				}
				if function.Type.Results != nil && len(function.Type.Results.List) != 0 {
					continue
				}
				if slices.Contains([]string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, function.Name.Name) && !seenMethods[function.Name.Name] {
					output.Methods = append(output.Methods, function.Name.Name)
					seenMethods[function.Name.Name] = true
				}
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(output); err != nil {
		log.Fatal(err)
	}
}

func isHTTP(expression ast.Expr) bool {
	identifier, ok := expression.(*ast.Ident)
	return ok && identifier.Name == "http"
}
