//go:build windows

package main

import (
	"context"
	"testing"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func TestPipeUsesProtectedCurrentUserACL(t *testing.T) {
	listener, path, cleanup, err := listenLocal("")
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	defer listener.Close()
	accepted := make(chan struct{})
	go func() {
		conn, _ := listener.Accept()
		if conn != nil {
			defer conn.Close()
		}
		<-accepted
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client, err := winio.DialPipeContext(ctx, path)
	if err != nil {
		close(accepted)
		t.Fatal(err)
	}
	defer client.Close()
	defer close(accepted)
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
		t.Fatalf("pipe ACL is not protected with a single user ACE: %s", descriptor.String())
	}
	var ace *windows.ACCESS_ALLOWED_ACE
	if err := windows.GetAce(dacl, 0, &ace); err != nil {
		t.Fatal(err)
	}
	if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || !(*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(user.User.Sid) {
		t.Fatalf("pipe ACL does not exclusively allow current user: %s", descriptor.String())
	}
}
