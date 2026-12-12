//go:build linux || darwin

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestIPCPrivateSocketAndCleanup(t *testing.T) {
	listener, path, cleanup, err := ipcListenLocal("")
	if err != nil {
		t.Fatal(err)
	}
	for target, mode := range map[string]os.FileMode{path: 0600, filepath.Dir(path): 0700} {
		info, err := os.Stat(target)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("wrong private permissions: %s %v", target, err)
		}
	}
	if duplicate, _, _, err := ipcListenLocal(path); err == nil {
		duplicate.Close()
		t.Fatal("caller controlled path accepted")
	}
	listener.Close()
	cleanup()
	if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
		t.Fatal("private directory not cleaned")
	}
}
