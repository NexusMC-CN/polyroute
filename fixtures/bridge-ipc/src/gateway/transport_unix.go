//go:build linux || darwin

package main

import (
	"net"
	"os"
	"path/filepath"
)

func listenLocal(path string) (net.Listener, string, func(), error) {
	directory := ""
	if path == "" {
		var err error
		directory, err = os.MkdirTemp("/tmp", "pripc-")
		if err != nil {
			return nil, "", nil, err
		}
		path = filepath.Join(directory, "bridge.sock")
	}
	cleanup := func() {
		if directory != "" {
			_ = os.Remove(directory)
		}
	}
	if !filepath.IsAbs(path) || len(path) >= 100 {
		cleanup()
		return nil, "", nil, errInvalidEndpoint
	}
	// Never unlink before binding: an existing endpoint belongs to its owner.
	listener, err := net.Listen("unix", path)
	if err != nil {
		cleanup()
		return nil, "", nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		_ = listener.Close()
		cleanup()
		return nil, "", nil, err
	}
	return listener, path, cleanup, nil
}
