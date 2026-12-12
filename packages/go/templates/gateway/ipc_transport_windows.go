//go:build windows

package main

import (
	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"net"
	"regexp"
	"strings"
)

func ipcListenLocal(path string) (net.Listener, string, func(), error) {
	prefix := string([]byte{92, 92, '.', 92, 'p', 'i', 'p', 'e', 92})
	if path == "" {
		id, err := ipcRandomID()
		if err != nil {
			return nil, "", nil, err
		}
		path = prefix + "polyroute-" + id
	}
	if !strings.HasPrefix(path, prefix) || len(path) > 256 || !regexp.MustCompile(`^[A-Za-z0-9._-]+$`).MatchString(strings.TrimPrefix(path, prefix)) {
		return nil, "", nil, ipcErrEndpoint
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, "", nil, err
	}
	// go-winio opens the first instance exclusively and rejects remote clients.
	listener, err := winio.ListenPipe(path, &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + user.User.Sid.String() + ")", MessageMode: false, InputBufferSize: 65536, OutputBufferSize: 65536})
	if err != nil {
		return nil, "", nil, err
	}
	return listener, path, func() {}, nil
}
