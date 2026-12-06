#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
InkFlow Note — 极简手写笔记与 PDF 批注桌面应用
专为 Windows 二合一触控本（HP Elite x2 G8 主动式手写笔）打造
基于 Microsoft Edge WebView2 (pywebview) 低延迟原生窗口外壳
"""

from __future__ import annotations

import base64
import ctypes
import json
import os
import sys
import threading
from pathlib import Path
from typing import Any, Optional

import webview


def enable_windows_high_dpi() -> None:
    """启用 Windows Per-Monitor DPI V2 感知与独立任务栏 AppUserModelID。"""
    if sys.platform != "win32":
        return
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("InkFlow.Note.Desktop")
    except Exception:
        pass
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def apply_win32_window_icon(title_keyword: str, ico_path: Path) -> None:
    """将自定义 .ico 图标绑定到原生 Win32 窗口句柄（标题栏与任务栏图标同步生效）。"""
    if sys.platform != "win32" or not ico_path.is_file():
        return
    try:
        user32 = ctypes.windll.user32
        IMAGE_ICON = 1
        LR_LOADFROMFILE = 0x0010
        WM_SETICON = 0x0080
        ICON_SMALL = 0
        ICON_BIG = 1

        h_small = user32.LoadImageW(None, str(ico_path), IMAGE_ICON, 32, 32, LR_LOADFROMFILE)
        h_big = user32.LoadImageW(None, str(ico_path), IMAGE_ICON, 256, 256, LR_LOADFROMFILE)

        for _ in range(15):
            hwnd = user32.FindWindowW(None, title_keyword)
            if hwnd:
                if h_small:
                    user32.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, h_small)
                if h_big:
                    user32.SendMessageW(hwnd, WM_SETICON, ICON_BIG, h_big)
                break
            import time
            time.sleep(0.1)
    except Exception:
        pass


def _first_path(dialog_result: Any) -> Optional[str]:
    if not dialog_result:
        return None
    if isinstance(dialog_result, (list, tuple)):
        return str(dialog_result[0]) if len(dialog_result) > 0 else None
    return str(dialog_result)


class DesktopBridge:
    """暴露给前端 WebView2 (window.pywebview.api) 的原生文件与窗口接口。"""

    def __init__(self, startup_file: Optional[str] = None) -> None:
        self._window: Optional[webview.Window] = None
        self._startup_file: Optional[str] = startup_file
        self._last_dir: str = str(Path.home() / "Documents")
        if not os.path.isdir(self._last_dir):
            self._last_dir = str(Path.home())

    def attach_window(self, window: webview.Window) -> None:
        self._window = window

    def ping(self) -> dict[str, Any]:
        return {
            "ok": True,
            "platform": sys.platform,
            "runtime": "pywebview-edgechromium",
        }

    def get_startup_file(self) -> dict[str, Any]:
        """如果通过命令行参数传入了 .pdf 或 .inknote 文件，启动后自动加载。"""
        if not self._startup_file or not os.path.isfile(self._startup_file):
            return {"ok": False}
        target = self._startup_file
        self._startup_file = None  # 仅消费一次
        return self._read_file_by_path(target)

    def _read_file_by_path(self, file_path: str) -> dict[str, Any]:
        try:
            p = Path(file_path).resolve()
            self._last_dir = str(p.parent)
            ext = p.suffix.lower()
            if ext == ".pdf":
                raw = p.read_bytes()
                return {
                    "ok": True,
                    "kind": "pdf",
                    "name": p.name,
                    "path": str(p),
                    "base64": base64.b64encode(raw).decode("ascii"),
                }
            else:
                text = p.read_text(encoding="utf-8")
                return {
                    "ok": True,
                    "kind": "inknote",
                    "name": p.name,
                    "path": str(p),
                    "content": text,
                }
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def open_document_dialog(self, mode: str = "any") -> dict[str, Any]:
        """
        打开本地 PDF 或 .inknote 笔记文件。
        mode: 'pdf' | 'inknote' | 'any'
        """
        if not self._window:
            return {"ok": False, "error": "窗口未就绪"}

        if mode == "pdf":
            file_types = ("PDF 文档 (*.pdf)", "所有文件 (*.*)")
        elif mode == "inknote":
            file_types = ("InkFlow 笔记 (*.inknote;*.json)", "所有文件 (*.*)")
        else:
            file_types = (
                "支持的文档 (*.pdf;*.inknote;*.json)",
                "PDF 文档 (*.pdf)",
                "InkFlow 笔记 (*.inknote;*.json)",
            )

        selected = self._window.create_file_dialog(
            webview.FileDialog.OPEN,
            directory=self._last_dir,
            allow_multiple=False,
            file_types=file_types,
        )
        chosen = _first_path(selected)
        if not chosen:
            return {"ok": False, "cancelled": True}
        return self._read_file_by_path(chosen)

    def save_notebook(
        self,
        json_content: str,
        suggested_name: str = "未命名笔记.inknote",
        current_path: Optional[str] = None,
        save_as: bool = False,
    ) -> dict[str, Any]:
        """保存当前笔记进度（.inknote JSON 格式，内嵌矢量笔迹、纸张配置与源 PDF）。"""
        if not self._window:
            return {"ok": False, "error": "窗口未就绪"}

        target_path: Optional[str] = None
        if current_path and not save_as and current_path.lower().endswith((".inknote", ".json")):
            target_path = current_path
        else:
            if not suggested_name.lower().endswith(".inknote"):
                base = Path(suggested_name).stem or "未命名笔记"
                suggested_name = f"{base}.inknote"

            selected = self._window.create_file_dialog(
                webview.FileDialog.SAVE,
                directory=self._last_dir,
                save_filename=suggested_name,
                file_types=("InkFlow 笔记 (*.inknote)", "JSON 文件 (*.json)"),
            )
            target_path = _first_path(selected)

        if not target_path:
            return {"ok": False, "cancelled": True}

        try:
            p = Path(target_path)
            if not p.suffix:
                p = p.with_suffix(".inknote")
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = p.with_suffix(p.suffix + ".tmp")
            tmp_path.write_text(json_content, encoding="utf-8")
            tmp_path.replace(p)

            self._last_dir = str(p.parent)
            self._window.set_title(f"{p.stem} — InkFlow 极简手写笔记")
            return {
                "ok": True,
                "path": str(p),
                "name": p.name,
            }
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def export_pdf(
        self,
        base64_pdf: str,
        suggested_name: str = "批注导出.pdf",
    ) -> dict[str, Any]:
        """将带手写批注的 PDF 字节流导出保存为本地新 PDF 文件。"""
        if not self._window:
            return {"ok": False, "error": "窗口未就绪"}

        if not suggested_name.lower().endswith(".pdf"):
            base = Path(suggested_name).stem or "批注导出"
            suggested_name = f"{base}.pdf"

        selected = self._window.create_file_dialog(
            webview.FileDialog.SAVE,
            directory=self._last_dir,
            save_filename=suggested_name,
            file_types=("PDF 文档 (*.pdf)",),
        )
        target_path = _first_path(selected)
        if not target_path:
            return {"ok": False, "cancelled": True}

        try:
            p = Path(target_path)
            if p.suffix.lower() != ".pdf":
                p = p.with_suffix(".pdf")
            p.parent.mkdir(parents=True, exist_ok=True)
            pdf_bytes = base64.b64decode(base64_pdf)
            p.write_bytes(pdf_bytes)
            self._last_dir = str(p.parent)
            return {
                "ok": True,
                "path": str(p),
                "name": p.name,
                "size": len(pdf_bytes),
            }
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def set_window_title(self, title: str) -> dict[str, Any]:
        if self._window:
            self._window.set_title(f"{title} — InkFlow 极简手写笔记")
        return {"ok": True}

    def toggle_fullscreen(self) -> dict[str, Any]:
        if self._window:
            self._window.toggle_fullscreen()
        return {"ok": True}


def main() -> None:
    enable_windows_high_dpi()

    # 开启 WebView2 零拷贝 GPU 光栅化与委派合成，进一步压低触控笔落墨至屏幕扫描延迟
    os.environ.setdefault(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--enable-gpu-rasterization --enable-zero-copy --disable-renderer-backgrounding --enable-features=CanvasOopRasterization",
    )

    base_dir = Path(__file__).resolve().parent
    index_html = base_dir / "app" / "index.html"
    icon_ico = base_dir / "app" / "assets" / "inkflow.ico"
    storage_dir = base_dir / ".webview_data"
    storage_dir.mkdir(parents=True, exist_ok=True)

    if not index_html.is_file():
        raise FileNotFoundError(f"找不到前端入口文件: {index_html}")

    startup_arg = sys.argv[1] if len(sys.argv) > 1 else None
    bridge = DesktopBridge(startup_file=startup_arg)

    win_title = "InkFlow — 极简手写笔记与 PDF 批注"
    window = webview.create_window(
        title=win_title,
        url=index_html.as_uri(),
        js_api=bridge,
        width=1360,
        height=920,
        min_size=(720, 520),
        background_color="#EEF0F5",
        text_select=False,
    )
    bridge.attach_window(window)

    if icon_ico.is_file():
        window.events.shown += lambda: threading.Thread(
            target=apply_win32_window_icon, args=(win_title, icon_ico), daemon=True
        ).start()

    # 优先使用 Microsoft Edge WebView2 (edgechromium) 获得原生 Windows Ink / Pointer Events 低延迟体验
    webview.start(
        gui="edgechromium",
        debug=("--debug" in sys.argv),
        private_mode=False,
        storage_path=str(storage_dir),
        icon=str(icon_ico) if icon_ico.is_file() else None,
    )


if __name__ == "__main__":
    main()
