//go:build linux || darwin

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSocketUsesPrivateDirectoryAndPermissions(t *testing.T) {
	listener, path, cleanup, err := listenLocal("")
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	defer listener.Close()
	for file, expected := range map[string]os.FileMode{path: 0600, filepath.Dir(path): 0700} {
		info, err := os.Stat(file)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != expected {
			t.Fatalf("%s mode %o, expected %o", file, info.Mode().Perm(), expected)
		}
	}
}
