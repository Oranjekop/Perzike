package service

import (
	"errors"
	"fmt"
	"time"

	kservice "github.com/kardianos/service"
)

type uninstallableService interface {
	Status() (kservice.Status, error)
	Stop() error
	Uninstall() error
}

// Uninstall stops and removes a service, including stopped or already removed services.
func Uninstall(s uninstallableService) error {
	return uninstall(s, 15*time.Second, 100*time.Millisecond)
}

func uninstall(s uninstallableService, timeout, interval time.Duration) error {
	status, err := s.Status()
	if errors.Is(err, kservice.ErrNotInstalled) {
		return nil
	}
	// Some managers report a failed service as a status error. Stopping it can
	// clear that state; verification still propagates real query failures.
	if err != nil || status != kservice.StatusStopped {
		if err := s.Stop(); err != nil {
			// A concurrent stop or uninstall may have completed after Status.
			status, statusErr := s.Status()
			if errors.Is(statusErr, kservice.ErrNotInstalled) {
				return nil
			}
			if statusErr != nil || status != kservice.StatusStopped {
				return fmt.Errorf("stop service before uninstall: %w", err)
			}
		}
		if err := waitForService(s, false, timeout, interval); err != nil {
			return err
		}
	}

	if err := s.Uninstall(); err != nil {
		if _, statusErr := s.Status(); errors.Is(statusErr, kservice.ErrNotInstalled) {
			return nil
		}
		return fmt.Errorf("uninstall service: %w", err)
	}

	return waitForService(s, true, timeout, interval)
}

func waitForService(s uninstallableService, removed bool, timeout, interval time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		status, err := s.Status()
		if errors.Is(err, kservice.ErrNotInstalled) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("verify service uninstall: %w", err)
		}
		if !removed && status == kservice.StatusStopped {
			return nil
		}
		if !time.Now().Before(deadline) {
			if removed {
				return errors.New("service is still installed after uninstall")
			}
			return errors.New("service did not stop before uninstall")
		}
		time.Sleep(interval)
	}
}
