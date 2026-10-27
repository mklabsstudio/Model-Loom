#!/usr/bin/env python3
"""Run one task-owned command with an external wall-clock deadline (exit 124)."""
import argparse
import math
import os
import signal
import subprocess
import sys


def positive_seconds(value):
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise argparse.ArgumentTypeError('seconds must be finite and greater than zero')
    return seconds


def stop_owned_processes(proc):
    if os.name == 'posix':
        # Popen created this process group; never use a caller's existing group.
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=0.3)
        except subprocess.TimeoutExpired:
            pass
        # Also stop descendants if the group leader exited before they did.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    elif os.name == 'nt':
        result = subprocess.run(
            ['taskkill', '/PID', str(proc.pid), '/T', '/F'],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5,
        )
        if result.returncode and proc.poll() is None:
            proc.kill()
    else:
        proc.kill()
    proc.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds', type=positive_seconds, required=True)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command:
        parser.error('supply a program and arguments after --')
    options = {'start_new_session': True} if os.name == 'posix' else {}
    if os.name == 'nt':
        options['creationflags'] = subprocess.CREATE_NEW_PROCESS_GROUP
    try:
        proc = subprocess.Popen(command, **options)
    except OSError as error:
        print(f'Cannot start command: {error.strerror}', file=sys.stderr)
        return 127
    try:
        code = proc.wait(timeout=args.seconds)
        return code if code >= 0 else 128 - code
    except subprocess.TimeoutExpired:
        stop_owned_processes(proc)
        print(f'TIMEOUT: command exceeded {args.seconds:g} seconds.', file=sys.stderr)
        return 124
    except KeyboardInterrupt:
        stop_owned_processes(proc)
        return 130


if __name__ == '__main__':
    sys.exit(main())
