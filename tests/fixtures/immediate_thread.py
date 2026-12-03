"""A ``threading.Thread`` stand-in that runs its target inline.

Tests use it to make a background turn/thread synchronous so the assertions can read
the result without sleeping. It has to honour the real ``threading.Thread`` contract,
not just the three keyword arguments one test happened to pass:

``subprocess.Popen._communicate`` spawns its pipe readers as
``Thread(target=self._readerthread, args=(fh, buffer))`` and then calls ``start()``
and ``join()`` on them. A fake that drops ``args`` therefore does not fail the test's
own thread — it fails CPython, with

    TypeError: Popen._readerthread() missing 2 required positional arguments: 'fh' and 'buffer'

the moment any code under test shells out (``git`` workspace-status calls do exactly
this), which reads like a subprocess/interpreter bug and is a fixture bug.

If you find yourself writing another local ``class _ImmediateThread``, import this
instead. Copying the signature is what produced ~30 drifting copies of it.
"""
from __future__ import annotations


class ImmediateThread:
    """Thread-compatible object that runs ``target(*args, **kwargs)`` inside ``start()``."""

    def __init__(self, target=None, args=(), kwargs=None, daemon=None, name=None, **_options):
        self._target = target
        self._args = tuple(args)
        self._kwargs = dict(kwargs or {})
        self.daemon = daemon
        self.name = name
        self.ident = None

    def start(self):
        if self._target is not None:
            self._target(*self._args, **self._kwargs)

    # ``run`` exists because threading code sometimes calls it directly; subclassing
    # Thread is not an option here (its __init__ would refuse a bare callable).
    def run(self):
        self.start()

    def join(self, timeout=None):
        """Already finished: the target ran inside start()."""

    def is_alive(self):
        return False

    def isDaemon(self):  # legacy threading API some callers still use
        return bool(self.daemon)

    def setDaemon(self, daemonic):
        self.daemon = bool(daemonic)


def immediate_thread(monkeypatch, module) -> type[ImmediateThread]:
    """Make ``module.threading.Thread`` run inline for this test; returns the fake class."""
    monkeypatch.setattr(module.threading, "Thread", ImmediateThread)
    return ImmediateThread
