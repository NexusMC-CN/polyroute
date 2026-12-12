//go:build windows

package main

import (
	"net"
	"regexp"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func listenLocal(path string) (net.Listener, string, func(), error) {
	if path == "" {
		path = `\\.\pipe\polyroute-ipc-` + randomID()
	}
	if !regexp.MustCompile(`^\\\\\.\\pipe\\[A-Za-z0-9._-]+$`).MatchString(path) {
		return nil, "", nil, errInvalidEndpoint
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, "", nil, err
	}
	// Protected DACL grants access only to the current user. go-winio uses
	// FILE_PIPE_REJECT_REMOTE_CLIENTS and FILE_CREATE for its first instance.
	listener, err := winio.ListenPipe(path, &winio.PipeConfig{
		SecurityDescriptor: "D:P(A;;GA;;;" + user.User.Sid.String() + ")",
		MessageMode:        false, InputBufferSize: 65536, OutputBufferSize: 65536,
	})
	if err != nil {
		return nil, "", nil, err
	}
	return listener, path, func() {}, nil
}
