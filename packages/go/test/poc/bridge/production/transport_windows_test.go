//go:build windows

package main

import (
	"context"
	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"testing"
	"time"
	"unsafe"
)

func TestIPCPrivateLocalExclusivePipe(t *testing.T) {
	listener, path, cleanup, err := ipcListenLocal("")
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	defer listener.Close()
	if duplicate, _, _, err := ipcListenLocal(path); err == nil {
		duplicate.Close()
		t.Fatal("duplicate pipe name accepted")
	}
	remote := string([]byte{92, 92}) + "localhost" + path[3:]
	if listener, _, _, err := ipcListenLocal(remote); err == nil {
		listener.Close()
		t.Fatal("remote pipe path accepted")
	}
	release := make(chan struct{})
	defer close(release)
	go func() {
		conn, _ := listener.Accept()
		if conn != nil {
			defer conn.Close()
		}
		<-release
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client, err := winio.DialPipeContext(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	descriptor, err := windows.GetSecurityInfo(windows.Handle(client.(interface{ Fd() uintptr }).Fd()), windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	control, _, err := descriptor.Control()
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 || dacl == nil || dacl.AceCount != 1 {
		t.Fatal("pipe DACL is not private and protected")
	}
	var ace *windows.ACCESS_ALLOWED_ACE
	if err := windows.GetAce(dacl, 0, &ace); err != nil {
		t.Fatal(err)
	}
	if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || !(*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(user.User.Sid) {
		t.Fatal("pipe does not exclusively allow current user")
	}
}
