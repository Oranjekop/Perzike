package service

import (
	"errors"
	"testing"
	"time"

	kservice "github.com/kardianos/service"
)

type uninstallStatus struct {
	status kservice.Status
	err    error
}

type fakeUninstallService struct {
	statuses       []uninstallStatus
	stopErr        error
	uninstallErr   error
	stopCalls      int
	uninstallCalls int
}

func (s *fakeUninstallService) Status() (kservice.Status, error) {
	current := s.statuses[0]
	if len(s.statuses) > 1 {
		s.statuses = s.statuses[1:]
	}
	return current.status, current.err
}

func (s *fakeUninstallService) Stop() error {
	s.stopCalls++
	return s.stopErr
}

func (s *fakeUninstallService) Uninstall() error {
	s.uninstallCalls++
	return s.uninstallErr
}

func TestUninstall(t *testing.T) {
	running := uninstallStatus{status: kservice.StatusRunning}
	stopped := uninstallStatus{status: kservice.StatusStopped}
	removed := uninstallStatus{err: kservice.ErrNotInstalled}
	denied := errors.New("access denied")

	tests := []struct {
		name           string
		service        fakeUninstallService
		wantErr        bool
		stopCalls      int
		uninstallCalls int
	}{
		{
			name:    "already removed",
			service: fakeUninstallService{statuses: []uninstallStatus{removed}},
		},
		{
			name:           "already stopped",
			service:        fakeUninstallService{statuses: []uninstallStatus{stopped, removed}},
			uninstallCalls: 1,
		},
		{
			name:           "running waits for stop and deletion",
			service:        fakeUninstallService{statuses: []uninstallStatus{running, running, stopped, stopped, removed}},
			stopCalls:      1,
			uninstallCalls: 1,
		},
		{
			name:           "concurrent stop",
			service:        fakeUninstallService{statuses: []uninstallStatus{running, stopped, stopped, removed}, stopErr: errors.New("not active")},
			stopCalls:      1,
			uninstallCalls: 1,
		},
		{
			name:      "concurrent removal during stop",
			service:   fakeUninstallService{statuses: []uninstallStatus{running, removed}, stopErr: kservice.ErrNotInstalled},
			stopCalls: 1,
		},
		{
			name:      "status query denied",
			service:   fakeUninstallService{statuses: []uninstallStatus{{err: denied}}},
			wantErr:   true,
			stopCalls: 1,
		},
		{
			name:           "failed service can be stopped and removed",
			service:        fakeUninstallService{statuses: []uninstallStatus{{err: errors.New("service in failed state")}, stopped, removed}},
			stopCalls:      1,
			uninstallCalls: 1,
		},
		{
			name:      "stop denied while still running",
			service:   fakeUninstallService{statuses: []uninstallStatus{running}, stopErr: denied},
			wantErr:   true,
			stopCalls: 1,
		},
		{
			name:      "stop never completes",
			service:   fakeUninstallService{statuses: []uninstallStatus{running}},
			wantErr:   true,
			stopCalls: 1,
		},
		{
			name:           "uninstall denied",
			service:        fakeUninstallService{statuses: []uninstallStatus{stopped}, uninstallErr: denied},
			wantErr:        true,
			uninstallCalls: 1,
		},
		{
			name:           "concurrent removal during uninstall",
			service:        fakeUninstallService{statuses: []uninstallStatus{stopped, removed}, uninstallErr: errors.New("no such file")},
			uninstallCalls: 1,
		},
		{
			name:           "uninstall succeeds but registration remains",
			service:        fakeUninstallService{statuses: []uninstallStatus{stopped}},
			wantErr:        true,
			uninstallCalls: 1,
		},
		{
			name:           "verification denied",
			service:        fakeUninstallService{statuses: []uninstallStatus{stopped, {err: denied}}},
			wantErr:        true,
			uninstallCalls: 1,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := uninstall(&tt.service, 10*time.Millisecond, time.Millisecond)
			if (err != nil) != tt.wantErr {
				t.Fatalf("uninstall error = %v, wantErr %v", err, tt.wantErr)
			}
			if tt.service.stopCalls != tt.stopCalls || tt.service.uninstallCalls != tt.uninstallCalls {
				t.Fatalf("Stop/Uninstall calls = %d/%d, want %d/%d",
					tt.service.stopCalls, tt.service.uninstallCalls, tt.stopCalls, tt.uninstallCalls)
			}
		})
	}
}
