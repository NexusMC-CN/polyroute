//go:build linux || darwin

package main

import (
	"net"
	"os"
	"path/filepath"
)

func ipcListenLocal(path string) (net.Listener, string, func(), error) {
	// Only create sockets in a directory owned by this server. No caller path
	// may be unlinked or have its permissions silently changed.
	if path != "" {
		return nil, "", nil, ipcErrEndpoint
	}
	directory, err := os.MkdirTemp("/tmp", "pripc-")
	if err != nil {
		return nil, "", nil, err
	}
	cleanup := func() { _ = os.Remove(directory) }
	if err = os.Chmod(directory, 0700); err != nil {
		cleanup()
		return nil, "", nil, err
	}
	path = filepath.Join(directory, "bridge.sock")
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
