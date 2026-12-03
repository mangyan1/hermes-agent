"""Storage interface handles for fake authorities: opened on a profile home, closed after each test.

A test module activates the closing fixture by importing ``close_storage_handles`` beside
``storage_handle``."""
import tempfile
from contextlib import contextmanager
from pathlib import Path

import pytest

_HANDLES = []


@pytest.fixture(autouse=True)
def close_storage_handles():
    yield
    while _HANDLES:
        _HANDLES.pop().close()


def storage_handle(home):
    """A storage interface handle on *home*'s state.db, closed after the test."""
    from persistence_assembly import open_persistence, profile_scope
    _HANDLES.append(open_persistence(profile_scope(home=home)))
    return _HANDLES[-1]


@contextmanager
def temp_state_db():
    """A throwaway profile home plus its storage handle, released in the right order.

    Use this instead of ``with tempfile.TemporaryDirectory() as tmp: db =
    storage_handle(Path(tmp))`` whenever the test body owns the directory. The
    handle returned by ``storage_handle`` stays in ``_HANDLES`` until teardown, so
    on Windows it still holds ``state.db`` open when ``TemporaryDirectory`` cleans
    up at the end of its ``with`` block — ``unlink`` then fails with
    ``PermissionError [WinError 32]`` and the test is reported as an error before
    any of its assertions count. POSIX removes an open file happily, which is why
    the same test is green on Linux and macOS. Here the handle is dropped from
    ``_HANDLES`` and closed before the directory is removed, on every platform.
    """
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        handle = storage_handle(home)
        try:
            yield home, handle
        finally:
            if handle in _HANDLES:
                _HANDLES.remove(handle)
            handle.close()
