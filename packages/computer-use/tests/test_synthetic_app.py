"""Exercise the disposable GTK fixture without connecting to a real display."""

import ctypes
import os
import runpy
import signal
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

FIXTURE = Path(__file__).parent / "fixtures/synthetic-app.py"
OWNED = "PI_CU_FIXTURE_OWNED_DISPLAY"


@pytest.fixture
def gtk(monkeypatch):
    monkeypatch.setattr(os, "environ", {"DISPLAY": ":99", OWNED: ":99"})
    library = Mock()
    monkeypatch.setattr(ctypes, "CDLL", Mock(return_value=library))
    return library


@pytest.mark.parametrize(
    "environment",
    [
        {"DISPLAY": ":0"},
        {"DISPLAY": ":0", OWNED: ":1"},
        {"DISPLAY": ":0", OWNED: ":0"},
        {"DISPLAY": ":99"},
        {"DISPLAY": "", OWNED: ":99"},
        {OWNED: ":99"},
        {"DISPLAY": "localhost:99.0", OWNED: "localhost:99.0"},
    ],
)
def test_refuse_foreign_display_before_loading_gtk(environment, monkeypatch, capsys):
    load = Mock(side_effect=AssertionError("GTK must stay unloaded"))
    monkeypatch.setattr(ctypes, "CDLL", load)
    monkeypatch.setattr(os, "environ", environment)
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(FIXTURE), run_name="__main__")
    assert result.value.code == 1
    assert "refusing a display that is not the owned display" in capsys.readouterr().err
    load.assert_not_called()


def test_missing_ctypes(monkeypatch, capsys):
    monkeypatch.setitem(sys.modules, "ctypes", None)
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(FIXTURE))
    assert result.value.code == 77
    assert "NOT RUN: `ctypes` unavailable" in capsys.readouterr().err


def test_missing_gtk(monkeypatch, capsys):
    monkeypatch.setattr(os, "environ", {"DISPLAY": ":99", OWNED: ":99"})
    monkeypatch.setattr(ctypes, "CDLL", Mock(side_effect=OSError("missing GTK")))
    assert runpy.run_path(str(FIXTURE))["main"]() == 77
    assert "NOT RUN: GTK runtime unavailable" in capsys.readouterr().err


def test_force_x11_before_attempting_connection(gtk, capsys):
    os.environ.update(GDK_BACKEND="wayland", WAYLAND_DISPLAY="wayland-0")

    def connect(*_args):
        assert os.environ["GDK_BACKEND"] == "x11"
        assert os.environ["DISPLAY"] == ":99"
        assert "WAYLAND_DISPLAY" not in os.environ
        return 0

    gtk.gtk_init_check.side_effect = connect
    assert runpy.run_path(str(FIXTURE))["main"]() == 1
    assert "GTK could not connect" in capsys.readouterr().err


@pytest.mark.parametrize("window_closed", [True, False])
def test_apply_and_clean_shutdown(gtk, monkeypatch, window_closed):
    handlers = {}
    monkeypatch.setattr(signal, "signal", handlers.__setitem__)
    gtk.gtk_entry_get_text.return_value = b"smoke text"
    gtk.gtk_events_pending.side_effect = [False, True]
    callback = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p)

    def dispatch(_blocking):
        callbacks = {
            c.args[1]: ctypes.cast(c.args[2], callback) for c in gtk.g_signal_connect_data.call_args_list
        }
        callbacks[b"clicked"](None, None)
        if window_closed:
            callbacks[b"destroy"](None, None)
        else:
            handlers[signal.SIGTERM](signal.SIGTERM, None)

    gtk.gtk_main_iteration_do.side_effect = dispatch
    assert runpy.run_path(str(FIXTURE))["main"]() == 0
    gtk.gtk_label_set_text.assert_called_once_with(gtk.gtk_label_new.return_value, b"Applied: smoke text")
    if window_closed:
        gtk.gtk_widget_destroy.assert_not_called()
    else:
        gtk.gtk_widget_destroy.assert_called_once_with(gtk.gtk_window_new.return_value)
