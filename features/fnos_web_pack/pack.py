"""飞牛原生 Web 管理界面，复用 Ghost 的 Engine 与 TaskService。"""

import asyncio
import base64
import hashlib
import json
import math
import os
import re
import threading
import time
from enum import Enum
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from loguru import logger

from app.client import buildClient
from app.config.cfg import ConfigItem, cfg, currentOutputFolder
from app.config.constants import VERSION
from app.config.paths import APP_DATA_DIR, EXECUTABLE_DIR
from app.models.pack import FeaturePack, PackConfig
from app.models.task import TaskOptions
from app.services.category_service import Category
from app.services.plan import Plan, PlanAction
from app.services.task_draft import TaskDraft
from app.services.task_service import NameConflictChoice
from app.services.update_service import UpdateService
from app.sources import Repo, fetchFile, fetchReleaseAsset
import app.sources as sourcesModule
import app.services.update_service as updateModule

# 飞牛版版本库指向打包者仓库。版本检测走多源（见 FnosUpdateService._fetchVersions），
# 下载在 GitHub 直连失败时回退 ghproxy 镜像，避免国内网络导致下载卡死。
updateModule.APP_REPO = Repo("wenming758/Ghost-Downloader-3")

_origFetchReleaseAsset = sourcesModule.fetchReleaseAsset

# 国内访问 GitHub Releases 经常超时，按实测可用性与速度排序尝试镜像。
MIRROR_PREFIXES = [
    "https://ghfast.top/",
    "https://ghproxy.cxkpro.top/",
    "https://ghproxy.monkeyray.net/",
    "https://ghproxy.net/",
    "https://hk.gh-proxy.com/",
    "https://gh-proxy.com/",
]


async def _fetchReleaseAssetMirror(repo, tag, asset, outputPath, onProgress=None):
    try:
        return await _origFetchReleaseAsset(repo, tag, asset, outputPath, onProgress=onProgress)
    except Exception as exc:
        logger.warning("GitHub 直连下载失败，尝试镜像: {}", repr(exc))
        ghUrl = f"https://github.com/{repo.name}/releases/download/{tag}/{asset}"
        last = exc
        for prefix in MIRROR_PREFIXES:
            url = f"{prefix}{ghUrl}"
            try:
                await fetchFile(url, outputPath, onProgress=onProgress)
                return url
            except Exception as e2:
                last = e2
                logger.debug("镜像下载失败 {}: {}", url, repr(e2))
        raise last


if getattr(updateModule, "fetchReleaseAsset", None) is not _fetchReleaseAssetMirror:
    updateModule.fetchReleaseAsset = _fetchReleaseAssetMirror
    sourcesModule.fetchReleaseAsset = _fetchReleaseAssetMirror


def packageVersion() -> str:
    candidates = [EXECUTABLE_DIR / "VERSION", Path(os.environ.get("TRIM_APPDEST", "")) / "VERSION"]
    for versionFile in candidates:
        try:
            value = versionFile.read_text(encoding="utf-8").strip()
            if value:
                return value
        except OSError:
            continue
    return VERSION


# Web 层显示和比较飞牛包修订号，不修改上游内核二进制。
PACKAGE_VERSION = packageVersion()
updateModule.VERSION = PACKAGE_VERSION


def coreVersion() -> str:
    """内置上游内核版本，由构建脚本写入 CORE_VERSION 文件。"""
    candidates = [EXECUTABLE_DIR / "CORE_VERSION", Path(os.environ.get("TRIM_APPDEST", "")) / "CORE_VERSION"]
    for versionFile in candidates:
        try:
            value = versionFile.read_text(encoding="utf-8").strip()
            if value:
                return value
        except OSError:
            continue
    return VERSION


CORE_VERSION = coreVersion()


def packageVersionKey(value: str) -> tuple[tuple[int, int, int], int]:
    match = re.match(r"^\s*v?(\d+(?:\.\d+)*)(?:-(\d+))?", str(value or ""))
    if not match:
        return (0, 0, 0), 0
    numbers = [int(item) for item in match.group(1).split(".")]
    revision = int(match.group(2) or 0)
    if len(numbers) > 3:
        revision = numbers.pop()
    numbers = (numbers + [0, 0, 0])[:3]
    return tuple(numbers), revision


def isPackageNewer(current: str, latest: str) -> bool:
    currentBase, currentRevision = packageVersionKey(current)
    latestBase, latestRevision = packageVersionKey(latest)
    return latestBase > currentBase or (latestBase == currentBase and latestRevision > currentRevision)


def displayPackageVersion(value: str) -> str:
    text = str(value or "").strip()
    match = re.match(r"^(\d+\.\d+\.\d+)\.(\d+)$", text)
    return f"{match.group(1)}-{match.group(2)}" if match else text

MAX_BODY = 2 * 1024 * 1024
# 浏览器本地上传的导入文件临时目录（位于应用可写数据目录，持久化但可随时清理）
UPLOAD_DIR = APP_DATA_DIR / "imports"
MAX_UPLOAD = 2 * 1024 * 1024 * 1024
MAX_BATCH_URLS = 10000
DELETED_TASKS_FILE = APP_DATA_DIR / "deleted_tasks.json"
MAX_DELETED_TASKS = 500
HIDDEN_CONFIGS = {
    "geometry", "hascompletedoobe", "expandedsettinggroups", "settinggrouporder",
    "recentfolders", "lastoutputfolder",
}
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/logo.png": ("logo.png", "image/png"),
    "/cartoon-background.svg": ("cartoon-background.svg", "image/svg+xml"),
}


class FnosUpdateService(UpdateService):
    # 基类 UpdateState 是带成员的 IntEnum，Python 不允许子类继承扩展，
    # 因此这里不再新增状态，复用基类的 IDLE/READY/FAILED 等状态。

    def __init__(self, coroutineRunner) -> None:
        super().__init__(coroutineRunner)
        self._appliedCache = None
        self._lastApplyError = ""
        self._applyLock = threading.Lock()
        self._applyRunning = False

    async def _check(self) -> None:
        await super()._check()
        info = self._infos.get("app")
        appData = self._versionsData.get("app", {})
        rawLatest = str(appData.get("version", ""))
        if info is None:
            return
        # 获取失败时明确标记为失败并把错误暴露给前端，
        # 避免被静默显示成“当前没有可用的新版本”，让用户误以为没有更新。
        if info.error or not rawLatest:
            self._emit("app", updateModule.UpdateState.FAILED,
                       error=info.error or updateModule.TaskError(
                           "无法连接更新服务器，请检查网络后重试"),
                       latestVersion="")
            return
        latest = str(appData.get("displayVersion") or displayPackageVersion(rawLatest))
        if isPackageNewer(PACKAGE_VERSION, rawLatest):
            if info.state == updateModule.UpdateState.IDLE:
                self._emit("app", updateModule.UpdateState.AVAILABLE,
                           label=f"Ghost Downloader {latest}", latestVersion=latest, error=None)
            else:
                self._emit("app", info.state, latestVersion=latest)
        elif info.state == updateModule.UpdateState.AVAILABLE:
            self._emit("app", updateModule.UpdateState.IDLE, latestVersion=latest, progress=0, error=None)
        else:
            self._emit("app", info.state, latestVersion=latest)

    async def _fetchVersions(self, repoName: str | None = None) -> dict | None:
        # 飞牛版不依赖上游镜像配置，自备多个国内可达源并发竞速：
        # 取成功结果里版本号最高的，避免某源（如 CDN）缓存旧版本造成“检测不到更新”；
        # 一旦拿到比当前新的版本就立即返回，无需等待慢源。全部失败才返回 None。
        name = repoName or updateModule.APP_REPO.name
        candidates = [
            ("jsdelivr", f"https://cdn.jsdelivr.net/gh/{name}@main/versions.json", False),
            ("ghproxy",
             f"https://ghproxy.monkeyray.net/https://raw.githubusercontent.com/{name}/main/versions.json",
             False),
            ("github-raw", f"https://raw.githubusercontent.com/{name}/main/versions.json", False),
            ("github-api",
             f"https://api.github.com/repos/{name}/contents/versions.json?ref=main", True),
        ]

        async def attempt(source: str, url: str, is_api: bool):
            client = buildClient(
                headers={"accept": "application/vnd.github+json"} if is_api else {},
                timeout=12, shouldVerifySsl=True,
            )
            try:
                resp = await client.get(url)
                resp.raise_for_status()
                if is_api:
                    envelope = await resp.json()
                    content = envelope.get("content", "") if isinstance(envelope, dict) else ""
                    if not content:
                        return None
                    data = json.loads(base64.b64decode(content).decode("utf-8"))
                else:
                    data = await resp.json()
                if isinstance(data, dict) and data.get("app", {}).get("version"):
                    return data
                return None
            except Exception as e:
                logger.debug("飞牛更新检查从 {} 失败: {}", source, repr(e))
                return None
            finally:
                client.close()

        pending = [asyncio.create_task(attempt(s, u, a)) for s, u, a in candidates]
        best: dict | None = None
        bestKey = ((0, 0, 0), 0)
        try:
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for fut in done:
                    try:
                        result = fut.result()
                    except Exception:
                        continue
                    if not isinstance(result, dict):
                        continue
                    ver = str(result.get("app", {}).get("version", ""))
                    if not ver:
                        continue
                    key = packageVersionKey(ver)
                    if best is None or key > bestKey:
                        best = result
                        bestKey = key
                # 已拿到结果且确认有更新 → 快速返回，不再等待慢源
                if best is not None and isPackageNewer(
                        PACKAGE_VERSION, best.get("app", {}).get("version", "")):
                    return best
        finally:
            for fut in pending:
                fut.cancel()
        if best is not None:
            return best
        logger.warning("飞牛更新检查：所有版本源（jsdelivr/ghproxy/github）均不可达")
        return None

    def canSelfUpdate(self) -> bool:
        return self._appliedCache is None

    def apply(self) -> bool:
        # 防重入：正在 apply 时直接拒绝，避免并发调用导致状态错乱。
        with self._applyLock:
            if self._applyRunning:
                return False
            self._applyRunning = True
        try:
            self._requireReady()
            applied = self._applyCache()
            self._appliedCache = applied
            logger.info("飞牛在线升级：已覆盖到 {}", applied.version)
            # 文件已覆盖，强制退出当前进程，由 supervisor 自动拉起新进程。
            self._restartApp()
            return True
        except Exception as e:
            # 不再 raise，改为记录错误并 emit FAILED，避免被 _onUpdateChanged
            # 吞掉后后端状态机卡死在 FAILED 导致前端永远显示"正在覆盖程序文件"。
            self._lastApplyError = str(e)
            logger.warning("飞牛在线升级应用失败：{}", e)
            self._emit("app", updateModule.UpdateState.FAILED,
                       label="应用失败，可重新检测并下载",
                       error=updateModule.TaskError(str(e)))
            return False
        finally:
            with self._applyLock:
                self._applyRunning = False

    def _restartApp(self) -> None:
        # 强制退出当前进程，由飞牛容器 supervisor（cmd_main.sh）自动拉起新进程。
        # 不再在 apply() 调用线程里做子线程阻塞 + Popen + 健康检查，
        # 避免 SystemExit 冒到线程死亡或 socket 未释放等复杂问题。
        logger.info("飞牛在线升级：文件已覆盖，强制退出进程让 supervisor 重启…")
        try:
            self._stopSelf()
        except BaseException as e:
            logger.warning("停止自身失败：{}", e)
        # 兜底：若 _stopSelf 未真正退出（例如当前不在主线程），os._exit 强退。
        os._exit(0)

    def _stopSelf(self) -> None:
        # 优雅停止：通知 supervisor 重新拉起。飞牛容器 cmd_main.sh 会循环启动
        # 主进程，旧进程退出后自动进入下一轮。
        import signal
        try:
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            os.kill(os.getpid(), signal.SIGTERM)
        except BaseException as e:
            logger.warning("SIGTERM 自身失败：{}", e)


class ApiError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def jsonValue(value):
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else 0
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, Enum):
        return jsonValue(value.value)
    if isinstance(value, dict):
        return {str(key): jsonValue(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [jsonValue(item) for item in value]
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", errors="replace")
    return str(value)


def authorizedRoots() -> list[Path]:
    result = []
    seen = set()
    # 主源：飞牛注入的授权环境变量
    for variable in ("TRIM_DATA_SHARE_PATHS", "TRIM_DATA_ACCESSIBLE_PATHS"):
        for raw in os.environ.get(variable, "").split(":"):
            if not raw.strip():
                continue
            try:
                path = Path(raw).resolve()
                key = os.path.normcase(str(path))
                if path.is_dir() and key not in seen:
                    seen.add(key)
                    result.append(path)
            except OSError:
                continue
    # Fallback：应用数据目录、下载目录、PKGVAR，确保 AI 调用时不会因
    # 环境变量缺失而拒绝已授权的路径。
    for extra in (APP_DATA_DIR, Path(os.environ.get("TRIM_PKGVAR", ""))):
        try:
            path = extra.resolve()
            key = os.path.normcase(str(path))
            if path.is_dir() and key not in seen:
                seen.add(key)
                result.append(path)
        except (OSError, ValueError):
            pass
    try:
        dl = Path(str(cfg.downloadFolder.value)).resolve()
        key = os.path.normcase(str(dl))
        if dl.is_dir() and key not in seen:
            seen.add(key)
            result.append(dl)
    except (OSError, ValueError):
        pass
    return result


def containedBy(path: Path, roots: list[Path]) -> bool:
    return any(path == root or root in path.parents for root in roots)


def resolveAuthorized(raw: str, roots: list[Path], writable: bool = False) -> Path:
    if not raw or not Path(raw).is_absolute():
        raise ApiError("请选择飞牛已授权的文件夹")
    try:
        path = Path(raw).resolve()
    except OSError as e:
        raise ApiError(f"目录无效：{e}") from e
    if not containedBy(path, roots):
        raise ApiError("该目录未授权，请在应用设置的“可访问文件”中添加", 403)
    if not path.is_dir():
        raise ApiError("目录不存在或不是文件夹")
    if writable and not os.access(path, os.W_OK):
        raise ApiError("应用没有该目录的写入权限，请检查读写授权", 403)
    return path


def resolveAuthorizedDestination(raw: str, roots: list[Path]) -> Path:
    """校验可尚未创建的目录，并检查其最近现有父目录可写。"""
    if not raw or not Path(raw).is_absolute():
        raise ApiError("请选择飞牛已授权的文件夹")
    try:
        path = Path(raw).resolve()
    except OSError as e:
        raise ApiError(f"目录无效：{e}") from e
    if not containedBy(path, roots):
        raise ApiError("该目录未授权，请在应用设置的“可访问文件”中添加", 403)
    if path.exists():
        return resolveAuthorized(str(path), roots, writable=True)
    parent = path.parent
    while not parent.exists() and parent != parent.parent:
        parent = parent.parent
    if not parent.is_dir() or not containedBy(parent, roots):
        raise ApiError("目录不存在或不是文件夹")
    if not os.access(parent, os.W_OK):
        raise ApiError("应用没有该目录的写入权限，请检查读写授权", 403)
    return path


def resolveAuthorizedFile(raw: str, roots: list[Path]) -> Path:
    if not raw or not Path(raw).is_absolute():
        raise ApiError("请选择飞牛已授权的文件")
    try:
        path = Path(raw).resolve()
    except OSError as e:
        raise ApiError(f"文件无效：{e}") from e
    if not containedBy(path, roots):
        raise ApiError("该文件未授权，请在应用设置的“可访问文件”中添加", 403)
    if not path.is_file():
        raise ApiError("文件不存在或不是普通文件")
    return path


def resolveImportFile(raw: str, roots: list[Path]) -> Path:
    """导入草稿允许两种来源：飞牛授权目录，或浏览器上传到应用数据目录的临时文件。"""
    if not raw or not Path(raw).is_absolute():
        raise ApiError("请选择要导入的文件")
    try:
        path = Path(raw).resolve()
    except OSError as e:
        raise ApiError(f"文件无效：{e}") from e
    if not (containedBy(path, roots) or containedBy(path, [UPLOAD_DIR.resolve()])):
        raise ApiError("该文件未授权，请在应用设置的“可访问文件”中添加", 403)
    if not path.is_file():
        raise ApiError("文件不存在或不是普通文件")
    return path


def toInt(value, message: str) -> int:
    if isinstance(value, bool):
        raise ApiError(message)
    try:
        return int(value)
    except (TypeError, ValueError) as e:
        raise ApiError(message) from e


def statusName(status) -> str:
    return str(getattr(status, "name", status)).lower()


def taskFilesToDict(task) -> list[dict]:
    return [
        {
            "index": file.index,
            "path": str(task.toDisplayPath(file)),
            "size": max(0, file.size),
            "selected": bool(file.selected),
            "downloaded": max(0, file.downloadedBytes),
            "completed": bool(file.completed),
        }
        for file in task.files or []
    ]


def taskStepsToDict(task) -> list[dict]:
    return [
        {
            "id": step.stepId,
            "index": step.stepIndex,
            "fileIndex": step.fileIndex,
            "status": statusName(step.status),
            "progress": round(step.progress, 2),
            "downloaded": max(0, step.receivedBytes),
            "speed": max(0, step.speed),
            "error": str(step.error) if step.error else "",
            "canPause": bool(step.canPause),
        }
        for step in task.steps
    ]


def taskToDict(task, taskService=None) -> dict:
    progress, speed, downloaded = task.currentSnapshot()
    error = task.lastError
    queuePosition = 0
    checksumProgress = None
    if taskService is not None:
        waitingOrder = taskService.waitingOrder()
        if task.taskId in waitingOrder:
            queuePosition = waitingOrder.index(task.taskId) + 1
        checksumProgress = taskService.checksumProgress(task)
    return {
        "id": task.taskId,
        "name": task.name,
        "url": task.url,
        "packId": task.packId,
        "status": statusName(task.status),
        "progress": round(progress, 2),
        "speed": speed,
        "downloaded": downloaded,
        "size": max(0, task.fileSize),
        "dir": str(task.outputFolder),
        "output": task.outputPath,
        "error": str(error) if error else "",
        "canPause": task.canPause,
        "createdAt": task.createdAt,
        "completedAt": task.completedAt,
        "category": task.category or "",
        "canEdit": bool(task.canEdit),
        "canSeed": bool(task.canSeed),
        "isSeeding": bool(task.isSeeding),
        "shouldSeed": bool(task.shouldSeed),
        "hasOutputFile": bool(task.hasOutputFile),
        "files": taskFilesToDict(task),
        "steps": taskStepsToDict(task),
        "checksumProgress": checksumProgress,
        "queuePosition": queuePosition,
    }


def m3u8DraftFields(task) -> dict:
    if str(task.packId).lower() != "m3u8":
        return {}
    try:
        from m3u8_pack.android import draftFields
        return jsonValue(draftFields(task))
    except Exception as e:
        logger.debug("读取 M3U8 Web 选项失败: {}", repr(e))
        return {}


def categoryToDict(category: Category) -> dict:
    return {
        "categoryId": category.categoryId,
        "id": category.categoryId,
        "name": str(category.name),
        "icon": str(category.icon),
        "extensions": list(category.extensions),
        "folder": category.folder or "",
    }


class FnosWebPack(FeaturePack):
    packId = "fnos_web"

    def __init__(self, services):
        super().__init__(services)
        self._runner = services.coroutineRunner
        self._speedMeter = services.speedMeter
        self._taskService = None
        self._featureService = None
        self._draft = None
        self._draftBaseOptions = {}
        self._plan = None
        self._planConnected = False
        self._server = None
        self._webDir = Path(__file__).parent / "web"
        self._updates = FnosUpdateService(self._runner)
        self._updates.changed.connect(self._onUpdateChanged)
        self._runtimeStates = {}
        self._deletedTasks = None
        self._pkgLock = threading.Lock()
        self._autoCheckTask = None
        self._pkgStates = {
            kind: {"checked": False, "latest": "", "rawLatest": "", "asset": {},
                   "state": "idle", "progress": 0.0, "error": "", "notes": ""}
            for kind in self.UPDATE_KINDS
        }

    async def activate(self) -> None:
        # 渠道持久化：即使当前包内的渠道常量丢失，也能沿用上次保存的渠道。
        stored = self._readStoredChannel()
        if stored:
            if not self.PROGRAM_CHANNEL_MANIFEST:
                self.PROGRAM_CHANNEL_MANIFEST = str(stored.get("manifest", ""))
            if not self.PROGRAM_CHANNEL_BASE:
                self.PROGRAM_CHANNEL_BASE = str(stored.get("base", ""))
            if not self.PROGRAM_CHANNEL_PAGE:
                self.PROGRAM_CHANNEL_PAGE = str(stored.get("page", ""))
        # FeatureService.register 注入的是 TaskService.add 和 FeatureService.parse 的绑定方法。
        self._taskService = self.addTask.__self__
        self._featureService = self.parse.__self__
        await self._onUiThread(self._createDraft)
        if self._plan is None:
            self._plan = Plan(allCompleted=lambda: self._taskService.runningCount() == 0)
        if not self._planConnected:
            self._taskService.tasksAllCompleted.connect(self._plan.trigger)
            self._planConnected = True
        try:
            port = int(os.environ.get("TRIM_SERVICE_PORT", "18090"))
        except ValueError:
            port = 18090
        self._server = await asyncio.start_server(
            self._handleClient, "0.0.0.0", port, limit=65536,
        )
        logger.info("飞牛原生 Web 界面已监听端口 {}", port)
        # 启动后在后台自动检测一次更新，前端据此弹窗提示。
        self._autoCheckTask = asyncio.create_task(self._autoCheckUpdates())

    def _createDraft(self):
        if self._draft is None:
            self._draft = TaskDraft(
                self._runner,
                self._featureService,
                lambda task, autoStart: self._taskService.add(
                    task, autoStart, NameConflictChoice.KEEP_BOTH,
                ),
            )
        return self._draft

    async def deactivate(self) -> None:
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None
        if self._planConnected:
            self._taskService.tasksAllCompleted.disconnect(self._plan.trigger)
            self._planConnected = False
        self._updates.changed.disconnect(self._onUpdateChanged)

    async def _onUiThread(self, function, *args):
        loop = asyncio.get_running_loop()
        future = loop.create_future()

        def invoke():
            try:
                result = function(*args)
            except Exception as e:
                loop.call_soon_threadsafe(future.set_exception, e)
            else:
                loop.call_soon_threadsafe(future.set_result, result)

        self._runner.post(invoke)
        return await future

    def _onUpdateChanged(self, info) -> None:
        if info.targetId != "app":
            return
        self._updateInfo = info

    # ---------- 检测更新（核心 / 程序） ----------
    # 本地测试渠道（构建时由 build.py 注入）。为空表示程序更新走 GitHub Releases。
    # 两个渠道仅更新地址不同，其余逻辑完全一致。
    PROGRAM_CHANNEL_MANIFEST = ""
    PROGRAM_CHANNEL_BASE = ""
    PROGRAM_CHANNEL_PAGE = ""

    UPDATE_KINDS = {
        "core": {
            "repo": "XiaoYouChR/Ghost-Downloader-3",
            "source": "https://github.com/XiaoYouChR/Ghost-Downloader-3/releases",
            "title": "核心更新",
        },
        "program": {
            "repo": "wenming758/Ghost-Downloader-3",
            "source": "https://github.com/wenming758/Ghost-Downloader-3/releases",
            "title": "程序更新",
        },
    }

    def _currentVersionOf(self, kind: str) -> str:
        return CORE_VERSION if kind == "core" else PACKAGE_VERSION

    def _channelPage(self, kind: str, fallback: str) -> str:
        """程序更新的下载页链接：本地渠道优先，升级注入不完整时从下载地址推导。"""
        if kind != "program":
            return fallback
        if self.PROGRAM_CHANNEL_PAGE:
            return self.PROGRAM_CHANNEL_PAGE
        if self.PROGRAM_CHANNEL_BASE:
            return self.PROGRAM_CHANNEL_BASE.rstrip("/") + "/index.html"
        return fallback

    def _pkgStatus(self, kind: str) -> dict:
        with self._pkgLock:
            state = dict(self._pkgStates[kind])
        config = self.UPDATE_KINDS[kind]
        current = self._currentVersionOf(kind)
        latest = str(state.get("latest", ""))
        return {
            "kind": kind,
            "title": config["title"],
            "current": current,
            "latest": latest,
            "checked": bool(state.get("checked")),
            "state": state.get("state", "idle"),
            "progress": round(float(state.get("progress", 0.0)), 1),
            "error": str(state.get("error", "")),
            "notes": str(state.get("notes", "")),
            "hasUpdate": bool(latest) and isPackageNewer(current, latest),
            "canSelfUpdate": self._canReplaceCore(),
            "source": self._channelPage(kind, config["source"]),
        }

    def _updatesStatus(self) -> dict:
        return {kind: self._pkgStatus(kind) for kind in self.UPDATE_KINDS}

    def _canReplaceCore(self) -> bool:
        try:
            return os.access(EXECUTABLE_DIR, os.W_OK) and os.access(EXECUTABLE_DIR.parent, os.W_OK)
        except OSError:
            return False

    def _setPkgState(self, kind: str, **changes) -> None:
        with self._pkgLock:
            self._pkgStates[kind].update(changes)

    async def _autoCheckUpdates(self) -> None:
        """启动后延迟在后台检测两类更新，失败不影响程序运行。"""
        await asyncio.sleep(12)
        for kind in ("program", "core"):
            try:
                with self._pkgLock:
                    checked = bool(self._pkgStates[kind].get("checked"))
                if not checked:
                    self._startPkgCheck(kind)
                    logger.info("启动自动检测更新：{}", self.UPDATE_KINDS[kind]["title"])
            except Exception as e:
                logger.debug("启动自动检测 {} 失败: {}", kind, repr(e))
            await asyncio.sleep(3)

    def _startPkgCheck(self, kind: str) -> dict:
        if kind not in self.UPDATE_KINDS:
            raise ApiError("未知的更新类型")
        with self._pkgLock:
            state = self._pkgStates[kind]
            if state.get("state") == "checking":
                return self._pkgStatus(kind)
            state.update({"state": "checking", "error": ""})
        self._runner.submit(self._checkPkgTask(kind))
        return self._pkgStatus(kind)

    async def _checkPkgTask(self, kind: str) -> None:
        config = self.UPDATE_KINDS.get(kind)
        if config is None:
            return
        try:
            if kind == "program" and self.PROGRAM_CHANNEL_MANIFEST:
                data = await asyncio.to_thread(
                    self._fetchManifestSync, self.PROGRAM_CHANNEL_MANIFEST)
            else:
                data = await self._updates._fetchVersions(config["repo"])
        except Exception as e:
            self._setPkgState(kind, state="failed", error=f"检查更新失败：{e}")
            return
        if not isinstance(data, dict):
            self._setPkgState(kind, checked=True, state="failed",
                              error="无法连接更新服务器，请检查网络后重试")
            return
        appData = data.get("app") or {}
        rawLatest = str(appData.get("version", ""))
        latest = str(appData.get("displayVersion") or displayPackageVersion(rawLatest))
        asset = ((appData.get("full") or {}).get("Linux-x86_64") or {})
        if kind == "program" and self.PROGRAM_CHANNEL_BASE and asset.get("file"):
            asset = dict(asset)
            asset["url"] = f"{self.PROGRAM_CHANNEL_BASE.rstrip('/')}/{asset['file']}"
        notes = str(appData.get("notes") or "").strip()
        if not notes and rawLatest:
            tag = rawLatest if rawLatest.startswith("v") else f"v{rawLatest}"
            try:
                notes = await asyncio.to_thread(
                    self._fetchReleaseNotesSync, config["repo"], tag)
            except Exception as e:
                logger.debug("获取 {} 更新说明失败: {}", config["title"], repr(e))
        if kind == "core":
            notes = self._chineseNotes(notes)
        self._setPkgState(kind, checked=True, state="idle", error="", latest=latest,
                          rawLatest=rawLatest, asset=asset, notes=notes, progress=0.0)

    @staticmethod
    def _chineseNotes(text: str) -> str:
        """更新说明只保留中文内容，剔除纯英文段落。"""
        if not text:
            return ""
        kept = []
        for line in text.splitlines():
            stripped = line.strip()
            if stripped and not re.search(r"[\u4e00-\u9fff]", stripped):
                continue
            if not stripped and (not kept or not kept[-1].strip()):
                continue
            kept.append(line.rstrip())
        return "\n".join(kept).strip()

    @staticmethod
    def _fetchReleaseNotesSync(repo: str, tag: str) -> str:
        """从 GitHub API 读取 Release 说明，供更新卡片展示；失败不影响检测。"""
        import urllib.request
        request = urllib.request.Request(
            f"https://api.github.com/repos/{repo}/releases/tags/{tag}",
            headers={"User-Agent": "GhostDownloader-fnos",
                     "Accept": "application/vnd.github+json"},
        )
        # 忽略系统 socks5 代理环境变量（urllib 不支持 socks5 会直接报错）。
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=8) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return str(payload.get("body") or "").strip()

    @staticmethod
    def _fetchManifestSync(url: str) -> dict:
        import urllib.request
        separator = "&" if "?" in url else "?"
        request = urllib.request.Request(
            f"{url}{separator}_t={int(time.time())}",
            headers={"Cache-Control": "no-cache", "User-Agent": "GhostDownloader-fnos"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=20) as response:
            return json.loads(response.read().decode("utf-8"))

    def _startPkgUpgrade(self, kind: str) -> bool:
        if kind not in self.UPDATE_KINDS:
            raise ApiError("未知的更新类型")
        with self._pkgLock:
            state = self._pkgStates[kind]
            if state.get("state") in {"checking", "downloading", "applying"}:
                return False
            rawLatest = str(state.get("rawLatest", ""))
            asset = dict(state.get("asset") or {})
        if not rawLatest or not asset.get("file"):
            raise ApiError("请先检测更新")
        if not self._canReplaceCore():
            self._setPkgState(kind, state="failed", error="程序目录不可写，无法在线升级")
            return False
        self._setPkgState(kind, state="downloading", progress=0.0, error="")
        self._runner.submit(self._upgradePkgTask(kind))
        return True

    async def _downloadUpdateFile(self, kind: str, url: str, part: Path) -> None:
        """下载更新包；若镜像在收尾阶段卡住（进度 100% 但连接不结束），
        连续 30 秒文件大小不再增长就主动中断，交由上层做 sha256 校验。"""
        task = asyncio.create_task(fetchFile(
            url, part,
            onProgress=lambda ratio: self._setPkgState(
                kind, progress=round(min(99.5, max(0.0, min(1.0, float(ratio or 0))) * 100), 1)),
        ))
        lastSize, idle = -1, 0
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=5)
                if task in done:
                    await task
                    return
                try:
                    size = part.stat().st_size
                except OSError:
                    size = 0
                if size > 0 and size == lastSize:
                    idle += 5
                else:
                    idle, lastSize = 0, size
                if idle >= 30:
                    task.cancel()
                    raise TimeoutError("下载停滞超过 30 秒")
        finally:
            if not task.done():
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass

    async def _upgradePkgTask(self, kind: str) -> None:
        with self._pkgLock:
            state = dict(self._pkgStates[kind])
        config = self.UPDATE_KINDS[kind]
        rawLatest = str(state.get("rawLatest", ""))
        asset = dict(state.get("asset") or {})
        target = APP_DATA_DIR / "updates" / str(asset.get("file"))
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            expected = str(asset.get("sha256") or "")
            if target.exists() and expected and self._fileSha256(target) != expected:
                target.unlink(missing_ok=True)
            if not target.exists():
                fileName = str(asset["file"])
                part = target.with_name(f"{fileName}.part")
                if asset.get("url"):
                    # 本地测试渠道：直接从自建静态站点下载。
                    urls = [str(asset["url"])]
                else:
                    tag = rawLatest if rawLatest.startswith("v") else f"v{rawLatest}"
                    ghUrl = f"https://github.com/{config['repo']}/releases/download/{tag}/{fileName}"
                    urls = [ghUrl] + [f"{prefix}{ghUrl}" for prefix in MIRROR_PREFIXES]
                lastError = None
                for url in urls:
                    try:
                        if part.exists():
                            part.unlink(missing_ok=True)
                        self._setPkgState(kind, progress=0.0)
                        await asyncio.wait_for(
                            self._downloadUpdateFile(kind, url, part), timeout=300)
                        lastError = None
                        break
                    except Exception as e:
                        lastError = e
                        logger.warning("更新包下载失败 {}: {}", url, repr(e))
                        # 镜像流在收尾阶段卡住时，文件往往已完整写入，校验通过即可继续。
                        if expected and part.exists() and self._fileSha256(part) == expected:
                            logger.info("下载虽未正常结束，但文件校验通过，继续升级")
                            lastError = None
                            break
                if lastError is not None:
                    if asset.get("url"):
                        raise RuntimeError(f"更新包下载失败（本地更新源不可用，请检查站点）：{lastError}")
                    raise RuntimeError(
                        f"更新包下载失败（已尝试 GitHub 直连与 {len(MIRROR_PREFIXES)} 个镜像，请检查网络后重试）：{lastError}")
                part.replace(target)
            if expected and self._fileSha256(target) != expected:
                target.unlink(missing_ok=True)
                raise RuntimeError("更新包校验失败，请重试")
            self._setPkgState(kind, state="applying", progress=100.0)
            channel = None
            sourceUrl = str(asset.get("url") or "")
            if kind == "program" and sourceUrl:
                # 从本次升级使用的下载地址推导渠道，避免旧版本渠道配置为空时
                # 升级后把本地测试版变成 GitHub 渠道。
                base = sourceUrl.rsplit("/", 1)[0] + "/"
                channel = {"manifest": base + "versions.json",
                           "base": base, "page": base + "index.html"}
            await asyncio.to_thread(self._applyPackage, target, rawLatest, kind, channel)
        except Exception as e:
            logger.warning("{}失败：{}", config["title"], e)
            self._setPkgState(kind, state="failed", error=str(e))

    @staticmethod
    def _fileSha256(path: Path) -> str:
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()

    @staticmethod
    def _fixPermissions(root: Path) -> None:
        """解包后补回可执行权限（Windows 打的 tar 只有 0666）。"""
        if os.name == "nt":
            return
        for dirPath, _dirNames, fileNames in os.walk(root):
            try:
                os.chmod(dirPath, 0o755)
            except OSError:
                continue
            for fileName in fileNames:
                try:
                    os.chmod(Path(dirPath) / fileName, 0o755)
                except OSError:
                    continue

    @staticmethod
    def _channelFile() -> Path:
        return APP_DATA_DIR / "channel.json"

    def _readStoredChannel(self) -> dict:
        try:
            data = json.loads(self._channelFile().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def _saveChannel(self, manifest: str, base: str, page: str) -> None:
        if not (manifest or base):
            return
        try:
            self._channelFile().write_text(json.dumps(
                {"manifest": manifest, "base": base, "page": page},
                ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError as e:
            logger.debug("保存更新渠道失败: {}", e)

    def _applyPackage(self, tarPath: Path, version: str, kind: str,
                      channel: dict | None = None) -> None:
        import shutil
        import tarfile
        staging = EXECUTABLE_DIR.parent / "bin_new_pkg"
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        staging.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tarPath, "r:xz") as archive:
            try:
                archive.extractall(staging, filter="fully_trusted")
            except TypeError:
                archive.extractall(staging)
        # 打包机若是 Windows，tar 会丢失 Linux 可执行位，覆盖升级后主程序会报
        # “不存在或不可执行”，这里统一补回权限。
        self._fixPermissions(staging)
        # 核心包来自上游，不含飞牛 Web 功能包；程序包自带，需要做渠道注入。
        features = EXECUTABLE_DIR / "features" / "fnos_web_pack"
        destination = staging / "features" / "fnos_web_pack"
        if kind == "core" and features.is_dir():
            if destination.exists():
                shutil.rmtree(destination, ignore_errors=True)
            shutil.copytree(features, destination)
        pack_file = destination / "pack.py"
        if pack_file.is_file():
            manifest = (channel or {}).get("manifest") or self.PROGRAM_CHANNEL_MANIFEST
            base = (channel or {}).get("base") or self.PROGRAM_CHANNEL_BASE
            page = (channel or {}).get("page") or self.PROGRAM_CHANNEL_PAGE
            self._saveChannel(manifest, base, page)
            text = pack_file.read_text(encoding="utf-8")
            text = text.replace(
                'PROGRAM_CHANNEL_MANIFEST = ""',
                f'PROGRAM_CHANNEL_MANIFEST = "{manifest}"')
            text = text.replace(
                'PROGRAM_CHANNEL_BASE = ""',
                f'PROGRAM_CHANNEL_BASE = "{base}"')
            text = text.replace(
                'PROGRAM_CHANNEL_PAGE = ""',
                f'PROGRAM_CHANNEL_PAGE = "{page}"')
            pack_file.write_text(text, encoding="utf-8")
        if kind == "core":
            (staging / "CORE_VERSION").write_text(str(version or ""), encoding="utf-8")
            # 核心包自带的上游 VERSION 是内核版本，需保留飞牛程序版本号。
            (staging / "VERSION").write_text(PACKAGE_VERSION, encoding="utf-8")
        backup = EXECUTABLE_DIR.parent / f"bin_backup_{int(time.time())}"
        EXECUTABLE_DIR.rename(backup)
        staging.rename(EXECUTABLE_DIR)
        # 启动脚本每次启动都会用 app/fnos_web_pack 覆盖数据目录里的 FeaturePack，
        # 但在线升级只重启进程、不会重跑 main start，因此这里必须同时更新运行目录，
        # 否则界面与升级逻辑仍是旧版本。
        new_pack = EXECUTABLE_DIR / "features" / "fnos_web_pack"
        public_pack = EXECUTABLE_DIR.parent / "fnos_web_pack"
        runtime_pack = APP_DATA_DIR / "features" / "fnos_web_pack"
        if new_pack.is_dir():
            for target in (public_pack, runtime_pack):
                try:
                    shutil.rmtree(target, ignore_errors=True)
                    shutil.copytree(new_pack, target)
                except OSError as e:
                    logger.warning("同步 FeaturePack 到 {} 失败：{}", target, e)
        logger.info("更新已应用（{} {}），准备重启", kind, version)
        self._restartApp()

    def _restartApp(self) -> None:
        # 强制退出当前进程，由 cmd_main.sh 的守护循环自动拉起新版本。
        logger.info("飞牛在线升级：文件已覆盖，强制退出进程让 supervisor 重启…")
        try:
            self._stopSelf()
        except BaseException as e:
            logger.warning("停止自身失败：{}", e)
        os._exit(0)

    def _stopSelf(self) -> None:
        import signal
        try:
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            os.kill(os.getpid(), signal.SIGTERM)
        except Exception as e:
            logger.warning("发送 SIGTERM 失败：{}", e)

    def _categoriesData(self) -> list[dict]:
        return [
            categoryToDict(category)
            for category in self._featureService._categoryService.categories()
        ]

    def _packsData(self) -> list[dict]:
        result = []
        for pack in self._featureService.packs:
            fileTypes = [
                {
                    "extensions": [str(extension) for extension in fileType.extensions],
                    "displayName": str(fileType.displayName),
                    "mimeType": str(fileType.mimeType),
                    "icon": str(fileType.icon),
                }
                for fileType in pack.fileTypes()
            ]
            pages = [
                {"id": page.__name__, "title": str(getattr(page, "title", ""))}
                for page in pack.pages()
            ]
            result.append({
                "id": pack.packId,
                "capturedLinks": str(pack.capturedLinks or ""),
                "fileTypes": fileTypes,
                "pages": pages,
            })
        return result

    def _planData(self) -> dict:
        if self._plan is None or self._plan.action is None:
            return {"action": "", "filePath": ""}
        return {
            "action": self._plan.action.name.lower(),
            "filePath": self._plan.filePath,
        }

    def _loadDeletedTasks(self) -> list[dict]:
        if self._deletedTasks is None:
            try:
                raw = DELETED_TASKS_FILE.read_text(encoding="utf-8")
                data = json.loads(raw)
                self._deletedTasks = data if isinstance(data, list) else []
            except (OSError, ValueError):
                self._deletedTasks = []
        return self._deletedTasks

    def _saveDeletedTasks(self) -> None:
        try:
            DELETED_TASKS_FILE.parent.mkdir(parents=True, exist_ok=True)
            DELETED_TASKS_FILE.write_text(
                json.dumps(self._deletedTasks or [], ensure_ascii=False), encoding="utf-8",
            )
        except OSError as e:
            logger.debug("保存已删除任务记录失败: {}", repr(e))

    def _recordDeletedTask(self, task, filesDeleted: bool) -> None:
        try:
            info = taskToDict(task, self._taskService)
        except Exception as e:
            logger.debug("序列化已删除任务失败: {}", repr(e))
            info = {}
        record = {
            "id": info.get("id") or str(getattr(task, "taskId", "")),
            "name": info.get("name") or getattr(task, "name", ""),
            "url": info.get("url") or getattr(task, "url", ""),
            "packId": info.get("packId") or getattr(task, "packId", ""),
            "size": info.get("size") or 0,
            "downloaded": info.get("downloaded") or 0,
            "dir": info.get("dir") or "",
            "output": info.get("output") or "",
            "status": info.get("status") or "",
            "createdAt": info.get("createdAt"),
            "completedAt": info.get("completedAt"),
            "category": info.get("category") or "",
            "filesDeleted": bool(filesDeleted),
            "deletedAt": int(time.time() * 1000),
        }
        tasks = self._loadDeletedTasks()
        taskId = str(record["id"])
        tasks[:] = [item for item in tasks if str(item.get("id")) != taskId]
        tasks.insert(0, record)
        del tasks[MAX_DELETED_TASKS:]
        self._saveDeletedTasks()

    def _clearDeletedTasks(self) -> None:
        self._loadDeletedTasks().clear()
        self._saveDeletedTasks()

    def _deleteDeletedRecords(self, ids: list[str]) -> None:
        idSet = {str(item) for item in ids if str(item)}
        if not idSet:
            return
        tasks = self._loadDeletedTasks()
        tasks[:] = [item for item in tasks if str(item.get("id")) not in idSet]
        self._saveDeletedTasks()

    def _deleteDeletedFiles(self, ids: list[str]) -> dict:
        """删除已删除任务记录对应的本地文件（含未完成任务的部分数据）。"""
        import shutil
        idSet = {str(item) for item in ids if str(item)}
        if not idSet:
            raise ApiError("请指定记录")
        roots = authorizedRoots()
        tasks = self._loadDeletedTasks()
        errors = []
        changed = False
        for item in tasks:
            if str(item.get("id")) not in idSet or item.get("filesDeleted"):
                continue
            raw = str(item.get("output") or "")
            if not raw or not Path(raw).is_absolute():
                errors.append(f"{item.get('name') or '未命名任务'}：记录缺少有效的保存路径")
                continue
            try:
                target = Path(raw).resolve()
                if any(target == root for root in roots):
                    raise ApiError("不能删除授权根目录")
                if not containedBy(target, roots):
                    raise ApiError("该路径未授权，请在应用设置的“可访问文件”中添加")
                if target.is_dir():
                    shutil.rmtree(target)
                elif target.is_file():
                    target.unlink()
                sidecar = Path(f"{target}.ghd")
                if sidecar.is_file():
                    sidecar.unlink()
                item["filesDeleted"] = True
                changed = True
            except Exception as e:
                errors.append(f"{item.get('name') or '未命名任务'}：{e}")
        if changed:
            self._saveDeletedTasks()
        if errors:
            raise ApiError("部分文件删除失败：" + "；".join(errors))
        return {"ok": True}

    def _stateSnapshot(self, roots: list[Path], defaultDir: str) -> dict:
        return {
            "version": PACKAGE_VERSION,
            "tasks": [taskToDict(task, self._taskService) for task in self._taskService.tasks],
            "deletedTasks": self._loadDeletedTasks(),
            "roots": [str(path) for path in roots],
            "defaultDir": defaultDir,
            "updates": self._updatesStatus(),
            "coreVersion": CORE_VERSION,
            "currentSpeed": self._speedMeter.currentSpeed,
            "speed": self._speedMeter.currentSpeed,
            "runningCount": self._taskService.runningCount(),
            "waitingOrder": self._taskService.waitingOrder(),
            "categories": self._categoriesData(),
            "packs": self._packsData(),
            "plan": self._planData(),
        }

    async def _state(self) -> dict:
        roots = authorizedRoots()
        try:
            defaultDir = str(resolveAuthorized(str(currentOutputFolder()), roots))
        except ApiError:
            defaultDir = str(roots[0]) if roots else ""
        return await self._onUiThread(self._stateSnapshot, roots, defaultDir)

    def _folderListing(self, raw: str, includeFiles: bool = False) -> dict:
        roots = authorizedRoots()
        if not raw:
            entries = [
                {"name": path.name or str(path), "path": str(path), "root": True}
                for path in roots
            ]
            return {
                "current": "", "parent": "", "roots": [str(p) for p in roots],
                "entries": entries, "files": [],
            }
        current = resolveAuthorized(raw, roots)
        entries = []
        files = []
        for child in sorted(current.iterdir(), key=lambda p: p.name.lower()):
            try:
                resolved = child.resolve()
                if not containedBy(resolved, roots):
                    continue
                if child.is_dir():
                    entries.append({"name": child.name, "path": str(resolved), "root": False})
                elif includeFiles and child.is_file():
                    files.append({
                        "name": child.name,
                        "path": str(resolved),
                        "size": resolved.stat().st_size,
                    })
            except OSError:
                continue
        parent = ""
        if current not in roots:
            candidate = str(current.parent)
            if containedBy(current.parent, roots):
                parent = candidate
        return {
            "current": str(current),
            "parent": parent,
            "roots": [str(p) for p in roots],
            "entries": entries,
            "files": files,
        }

    def _defaultOutputFolder(self) -> Path:
        roots = authorizedRoots()
        try:
            return resolveAuthorized(str(currentOutputFolder()), roots, writable=True)
        except ApiError:
            if not roots:
                raise
            return resolveAuthorized(str(roots[0]), roots, writable=True)

    def _draftOptions(self, payload: dict) -> dict:
        rawFolder = str(payload.get("dir", payload.get("outputFolder", "")) or "").strip()
        folder = resolveAuthorized(rawFolder, authorizedRoots(), writable=True) if rawFolder else self._defaultOutputFolder()
        options = {"outputFolder": folder}
        if "subworkerCount" in payload:
            count = toInt(payload["subworkerCount"], "预分配线程数无效")
            minimum, maximum = cfg.preBlockNum.range
            if not minimum <= count <= maximum:
                raise ApiError(f"预分配线程数应在 {minimum} 到 {maximum} 之间")
            options["subworkerCount"] = count
        return options

    def _validateTaskDestination(self, task) -> None:
        _, folder = self._featureService._categoryService.outputFolderOf(task)
        resolveAuthorizedDestination(str(folder), authorizedRoots())

    def _cardsData(self, task, edit: bool = False) -> dict:
        factory = self._featureService.editCards if edit else self._featureService.optionCards
        cards = factory(task, None)
        classes = []
        options = {}
        try:
            for card in cards:
                classes.append(type(card).__name__)
                cardOptions = card.options()
                if isinstance(cardOptions, dict):
                    options.update(cardOptions)
        finally:
            for card in cards:
                card.deleteLater()
        return {"classes": classes, "options": jsonValue(options)}

    def _draftTaskData(self, task) -> dict:
        result = taskToDict(task, self._taskService)
        cards = self._cardsData(task)
        result["options"] = cards["options"]
        result["optionCards"] = cards["classes"]
        result["draftFields"] = m3u8DraftFields(task)
        return result

    def _draftData(self) -> dict:
        items = []
        for item in self._draft.items():
            items.append({
                "url": item.url,
                "pending": bool(item.parseId),
                "error": str(item.error) if item.error else "",
                "task": self._draftTaskData(item.task) if item.task is not None else None,
            })
        return {
            "items": items,
            "baseOptions": jsonValue(self._draftBaseOptions),
            "canConfirm": self._draft.canConfirm(),
            "pending": any(item.parseId for item in self._draft.items()),
        }

    async def _getDraft(self) -> dict:
        return await self._onUiThread(self._draftData)

    def _urlsFromPayload(self, payload: dict) -> list[str]:
        rawUrls = payload.get("urls", [])
        if isinstance(rawUrls, str):
            candidates = rawUrls.splitlines()
        elif isinstance(rawUrls, list):
            candidates = rawUrls
        else:
            raise ApiError("urls 必须是数组或文本")
        text = payload.get("text", "")
        if not isinstance(text, str):
            raise ApiError("text 必须是文本")
        candidates = [*candidates, *text.splitlines()]
        result = []
        seen = set()
        for raw in candidates:
            if not isinstance(raw, str):
                raise ApiError("下载链接必须是文本")
            url = raw.strip()
            if not url:
                continue
            if len(url) > 32768:
                raise ApiError("下载链接过长")
            if url not in seen:
                seen.add(url)
                result.append(url)
        if len(result) > MAX_BATCH_URLS:
            raise ApiError(f"一次最多添加 {MAX_BATCH_URLS} 个链接")
        return result

    async def _setDraftUrls(self, payload: dict) -> dict:
        urls = self._urlsFromPayload(payload)
        options = self._draftOptions(payload)

        def apply():
            self._draftBaseOptions = options
            self._draft.setBaseOptions(options)
            self._draft.setUrls(urls)
            return self._draftData()

        return await self._onUiThread(apply)

    async def _editDraftItem(self, payload: dict) -> dict:
        url = str(payload.get("url", "")).strip()
        if not url:
            raise ApiError("请指定要编辑的草稿 URL")
        options = payload.get("options", {})
        if not isinstance(options, dict):
            raise ApiError("options 必须是对象")
        options = dict(options)
        rawFolder = options.get("outputFolder", options.get("dir"))
        if rawFolder is not None:
            options.pop("dir", None)
            options["outputFolder"] = resolveAuthorized(
                str(rawFolder), authorizedRoots(), writable=True,
            )
        selected = None
        if "selectedIndexes" in payload:
            rawSelected = payload["selectedIndexes"]
            if not isinstance(rawSelected, (list, tuple, set)):
                raise ApiError("selectedIndexes 必须是数组")
            try:
                selected = {int(index) for index in rawSelected}
            except (TypeError, ValueError) as e:
                raise ApiError("selectedIndexes 必须是整数数组") from e
        timeRange = payload.get("timeRange", options.pop("timeRange", None))
        hasTimeRange = (
            timeRange is not None or "startTime" in payload or "endTime" in payload
            or "startTime" in options or "endTime" in options
        )
        if isinstance(timeRange, dict):
            startTime = timeRange.get("startTime", 0)
            endTime = timeRange.get("endTime", 0)
        elif isinstance(timeRange, (list, tuple)) and len(timeRange) == 2:
            startTime, endTime = timeRange
        else:
            startTime = payload.get("startTime", options.pop("startTime", 0))
            endTime = payload.get("endTime", options.pop("endTime", 0))
        if hasTimeRange:
            startTime = toInt(startTime, "裁剪开始时间无效")
            endTime = toInt(endTime, "裁剪结束时间无效")
        categoryProvided = "category" in payload or "categoryId" in payload
        category = payload.get("category", payload.get("categoryId"))
        if category is not None:
            category = str(category)

        def apply():
            item = self._draft.itemByUrl(url)
            if item is None:
                raise ApiError("草稿不存在", 404)
            if item.task is None:
                raise ApiError("草稿尚未解析完成", 409)

            def mutate(task):
                if "name" in payload:
                    task.setName(str(payload["name"]))
                if selected is not None:
                    task.setSelection(selected)
                if options:
                    task.setOptions(options)
                if hasTimeRange:
                    setter = getattr(task, "setTimeRange", None)
                    if not callable(setter):
                        raise ApiError("该任务不支持时间范围裁剪")
                    setter(startTime, endTime)

            self._draft.update(url, mutate)
            if categoryProvided:
                self._draft.setUrlCategory(url, category)
            return self._draftData()

        return await self._onUiThread(apply)

    async def _refreshDraft(self, payload: dict) -> dict:
        url = str(payload.get("url", "")).strip()

        def apply():
            if url:
                if self._draft.itemByUrl(url) is None:
                    raise ApiError("草稿不存在", 404)
                self._draft.refresh(url)
            else:
                self._draft.refreshFailed()
            return self._draftData()

        return await self._onUiThread(apply)

    async def _confirmDraft(self, payload: dict) -> dict:
        autoStart = payload.get("autoStart", True)
        if not isinstance(autoStart, bool):
            raise ApiError("autoStart 必须是布尔值")

        def apply():
            if not self._draft.canConfirm():
                raise ApiError("没有可确认的解析任务")
            roots = authorizedRoots()
            for item in self._draft.items():
                if item.task is not None:
                    resolveAuthorized(str(item.task.outputFolder), roots, writable=True)
                    self._validateTaskDestination(item.task)
            taskIds = [item.task.taskId for item in self._draft.items() if item.task is not None]
            self._draft.confirm(autoStart=autoStart)
            result = self._draftData()
            result.update({"ok": True, "addedTaskIds": taskIds})
            return result

        return await self._onUiThread(apply)

    async def _clearDraft(self) -> dict:
        def apply():
            self._draft.clear()
            self._draftBaseOptions = {}
            return self._draftData()

        return await self._onUiThread(apply)

    async def _supportedExtensions(self) -> set[str]:
        fileTypes = await self._onUiThread(self._featureService.fileTypes)
        return {
            str(extension).lower() if str(extension).startswith(".") else "." + str(extension).lower()
            for fileType in fileTypes
            for extension in fileType.extensions
            if str(extension)
        }

    async def _importDraft(self, payload: dict) -> dict:
        paths = payload.get("paths")
        if not isinstance(paths, list) or not paths:
            raise ApiError("请选择要导入的文件")
        extensions = await self._supportedExtensions()
        roots = authorizedRoots()
        uris = []
        for raw in paths:
            path = resolveImportFile(str(raw), roots)
            if not any(path.name.lower().endswith(extension) for extension in extensions):
                raise ApiError(f"不支持导入该文件类型：{path.name}")
            uris.append(path.as_uri())
        baseOptions = self._draftBaseOptions or self._draftOptions({})

        def apply():
            self._draftBaseOptions = dict(baseOptions)
            self._draft.setBaseOptions(baseOptions)
            self._draft.setUrls([*self._draft.urls(), *uris])
            return self._draftData()

        return await self._onUiThread(apply)

    async def _batch(self, payload: dict) -> dict:
        template = payload.get("template", payload.get("text", ""))
        if not isinstance(template, str) or not template.strip():
            raise ApiError("请输入批量链接模板")
        from app.view.dialogs.batch_url import expandTemplate
        urls = expandTemplate(template.strip())
        if len(urls) > MAX_BATCH_URLS:
            raise ApiError(f"批量模板最多展开 {MAX_BATCH_URLS} 个链接")
        return {"urls": urls, "count": len(urls)}

    async def _addTask(self, payload: dict) -> dict:
        url = str(payload.get("url", "")).strip()
        if not url or len(url) > 32768:
            raise ApiError("请输入有效的下载链接")
        folder = resolveAuthorized(str(payload.get("dir", "")), authorizedRoots(), writable=True)
        options = TaskOptions(url=url, outputFolder=folder)
        try:
            task = await self._featureService.parse(options)
        except Exception as e:
            raise ApiError(f"链接解析失败：{e}") from e
        name = str(payload.get("name", "")).strip()
        if name:
            await self._onUiThread(task.setName, name)

        def add():
            self._validateTaskDestination(task)
            return self._taskService.add(task, True, NameConflictChoice.KEEP_BOTH)

        added = await self._onUiThread(add)
        if not added:
            raise ApiError("任务未能添加，请查看应用日志")
        return {"ok": True, "task": await self._onUiThread(taskToDict, task, self._taskService)}

    def _taskDetail(self, taskId: str) -> dict:
        task = self._taskService.taskById(taskId)
        if task is None:
            raise ApiError("任务不存在或已删除", 404)
        data = taskToDict(task, self._taskService)
        optionData = self._cardsData(task)
        editData = self._cardsData(task, edit=True)
        data.update({
            "options": optionData["options"],
            "optionCards": optionData["classes"],
            "editOptions": editData["options"],
            "editCards": editData["classes"],
            "draftFields": m3u8DraftFields(task),
        })
        return {"task": data, "raw": jsonValue(task.toDict())}

    async def _taskAction(self, payload: dict) -> dict:
        action = str(payload.get("action", ""))
        rawIds = payload.get("ids")
        if rawIds is None:
            rawIds = [payload.get("id", "")]
        if not isinstance(rawIds, list):
            raise ApiError("ids 必须是数组")
        taskIds = list(dict.fromkeys(str(taskId) for taskId in rawIds if str(taskId)))
        selected = None
        if action == "update_selection":
            rawSelected = payload.get("selectedIndexes")
            if not isinstance(rawSelected, (list, tuple, set)):
                raise ApiError("selectedIndexes 必须是数组")
            try:
                selected = {int(index) for index in rawSelected}
            except (TypeError, ValueError) as e:
                raise ApiError("selectedIndexes 必须是整数数组") from e
        algorithm = str(payload.get("algorithm", "")).strip().lower()
        if action == "start_checksum" and not algorithm:
            raise ApiError("请选择校验算法")

        def perform():
            if action == "pause_all":
                self._taskService.pauseAll()
                return True
            if action == "start_all":
                self._taskService.startAll()
                return True
            if not taskIds:
                raise ApiError("请指定任务")
            if action == "move_front":
                self._taskService.moveToFront(taskIds)
                return True
            tasks = []
            for taskId in taskIds:
                task = self._taskService.taskById(taskId)
                if task is None:
                    raise ApiError(f"任务不存在或已删除：{taskId}", 404)
                tasks.append(task)
            for task in tasks:
                if action == "pause":
                    self._taskService.pause(task)
                elif action == "resume":
                    self._taskService.start(task)
                elif action == "redownload":
                    self._taskService.redownload(task)
                elif action == "delete":
                    if payload.get("files", False):
                        resolveAuthorized(str(task.outputFolder), authorizedRoots(), writable=True)
                    self._recordDeletedTask(task, bool(payload.get("files", False)))
                    self._taskService.delete(task, bool(payload.get("files", False)))
                elif action == "set_category":
                    categoryId = str(payload.get("categoryId", payload.get("category", "")))
                    self._taskService.setCategory(task, categoryId)
                elif action == "update_selection":
                    self._taskService.updateSelection(task, selected)
                elif action == "start_seeding":
                    self._taskService.startSeeding(task)
                elif action == "stop_seeding":
                    self._taskService.stopSeeding(task)
                elif action == "start_checksum":
                    self._taskService.startChecksum(task, algorithm)
                elif action == "cancel_checksum":
                    self._taskService.cancelChecksum(task)
                elif action == "terminate_live":
                    mainStep = getattr(task, "mainStep", None)
                    terminate = getattr(mainStep, "terminate", None)
                    if callable(terminate):
                        terminate()
                else:
                    raise ApiError("不支持的任务操作")
            return True

        await self._onUiThread(perform)
        return {"ok": True}

    async def _editTask(self, payload: dict) -> dict:
        taskId = str(payload.get("id", ""))
        if not taskId:
            raise ApiError("请指定任务")
        options = payload.get("options")
        if options is None:
            options = {key: value for key, value in payload.items() if key != "id"}
        if not isinstance(options, dict):
            raise ApiError("options 必须是对象")
        options = dict(options)
        if "dir" in options and "outputFolder" not in options:
            options["outputFolder"] = options.pop("dir")
        if "outputFolder" in options:
            options["outputFolder"] = resolveAuthorized(
                str(options["outputFolder"]), authorizedRoots(), writable=True,
            )
        newUrl = str(options.pop("url", "") or "").strip()
        if len(newUrl) > 32768:
            raise ApiError("下载链接过长")

        def findTask():
            task = self._taskService.taskById(taskId)
            if task is None:
                raise ApiError("任务不存在或已删除", 404)
            return task, task.url

        task, currentUrl = await self._onUiThread(findTask)
        newTask = None
        if newUrl and newUrl != currentUrl:
            try:
                newTask = await self._featureService.parse(
                    TaskOptions.fromOptions({**options, "url": newUrl}),
                )
            except Exception as e:
                raise ApiError(f"链接解析失败：{e}") from e

        def edit():
            if newTask is None:
                self._taskService.edit(task, options)
            else:
                self._taskService.edit(task, options, newTask)

        await self._onUiThread(edit)
        return {"ok": True}

    def _configItemMap(self) -> dict[str, ConfigItem]:
        result = {}
        for cls in type(cfg).__mro__:
            for attrName, item in vars(cls).items():
                if isinstance(item, ConfigItem) and attrName not in result:
                    result[attrName] = item
        existing = set(map(id, result.values()))
        for item in PackConfig._items.values():
            if id(item) not in existing:
                result[item.key] = item
                existing.add(id(item))
        return result

    def _isVisibleConfig(self, attrName: str, item: ConfigItem) -> bool:
        return (
            attrName.casefold() not in HIDDEN_CONFIGS
            and str(item.name).casefold() not in HIDDEN_CONFIGS
        )

    def _configType(self, item: ConfigItem, value) -> str:
        serializer = getattr(item, "serializer", None)
        if type(serializer).__name__ == "PathSerializer" or isinstance(value, Path):
            return "path"
        if getattr(item, "options", None) is not None:
            return "enum"
        if getattr(item, "range", None) is not None:
            return "range"
        if isinstance(value, bool):
            return "bool"
        if isinstance(value, int):
            return "int"
        if isinstance(value, float):
            return "float"
        if isinstance(value, list):
            return "list"
        if isinstance(value, dict):
            return "dict"
        return "string"

    def _configData(self) -> dict:
        items = []
        for attrName, item in self._configItemMap().items():
            if not self._isVisibleConfig(attrName, item):
                continue
            value = item.value
            options = getattr(item, "options", None)
            rangeValue = getattr(item, "range", None)
            items.append({
                "key": str(item.key),
                "group": str(item.group),
                "name": str(item.name),
                "value": jsonValue(value),
                "type": self._configType(item, value),
                "default": jsonValue(getattr(item, "defaultValue", value)),
                "options": jsonValue(list(options)) if options is not None else [],
                "range": list(rangeValue) if rangeValue is not None else None,
                "restart": bool(getattr(item, "restart", False)),
            })
        return {"items": items}

    def _restoreConfigOption(self, item: ConfigItem, value):
        options = getattr(item, "options", None)
        if options is None:
            return value
        if value in options:
            return value
        if isinstance(value, str):
            for option in options:
                if (
                    value == str(option)
                    or value == str(getattr(option, "value", option))
                    or value == getattr(option, "name", None)
                ):
                    return option
        raise ApiError(f"配置项 {item.key} 的选项无效")

    async def _setConfig(self, payload: dict) -> dict:
        values = payload.get("values")
        if not isinstance(values, dict):
            raise ApiError("values 必须是对象")
        itemMap = self._configItemMap()
        byKey = {}
        for attrName, item in itemMap.items():
            byKey[attrName] = item
            byKey[str(item.key)] = item
            byKey[str(item.name)] = item
        changes = []
        roots = authorizedRoots()
        for key, value in values.items():
            item = byKey.get(str(key))
            if item is None:
                raise ApiError(f"未知配置项：{key}")
            attrName = next((name for name, candidate in itemMap.items() if candidate is item), "")
            if not self._isVisibleConfig(attrName, item) and item is not cfg.lastOutputFolder:
                raise ApiError(f"该配置项不允许通过 Web 修改：{key}", 403)
            value = self._restoreConfigOption(item, value)
            if self._configType(item, item.value) == "path":
                value = str(resolveAuthorized(str(value), roots, writable=True))
            changes.append((item, value))

        def apply():
            for item, value in changes:
                cfg.set(item, value)
            return self._configData()

        result = await self._onUiThread(apply)
        result["ok"] = True
        return result

    def _categoryFromPayload(self, payload: dict) -> Category:
        data = payload.get("category", payload)
        if not isinstance(data, dict):
            raise ApiError("分类数据必须是对象")
        data = dict(data)
        data["name"] = str(data.get("name", "")).strip()
        if not data["name"]:
            raise ApiError("分类名称不能为空")
        if "icon" in data:
            data["icon"] = str(data["icon"])
        if "folder" in data and data["folder"] is not None:
            data["folder"] = str(data["folder"]).strip()
        return Category.fromDict(data)

    def _validateCategoryFolder(self, category: Category) -> None:
        if not category.folder:
            return
        folder = category.folder.replace("{default}", str(cfg.downloadFolder.value))
        resolveAuthorizedDestination(folder, authorizedRoots())

    async def _categories(self) -> dict:
        return {"categories": await self._onUiThread(self._categoriesData)}

    async def _categoryAction(self, action: str, payload: dict) -> dict:
        service = self._featureService._categoryService

        def apply():
            if action in {"add", "update"}:
                category = self._categoryFromPayload(payload)
                self._validateCategoryFolder(category)
                if action == "update" and service.categoryById(category.categoryId) is None:
                    raise ApiError("分类不存在", 404)
                if action == "add":
                    service.addCategory(category)
                else:
                    service.updateCategory(category)
            elif action == "delete":
                categoryId = str(payload.get("categoryId", payload.get("id", "")))
                if not categoryId:
                    raise ApiError("请指定分类")
                service.removeCategory(categoryId)
            elif action == "reset":
                service.reset()
            elif action == "reorder":
                categoryIds = payload.get("categoryIds", payload.get("ids"))
                if not isinstance(categoryIds, list):
                    raise ApiError("categoryIds 必须是数组")
                service.reorder([str(categoryId) for categoryId in categoryIds])
            return {"ok": True, "categories": self._categoriesData()}

        return await self._onUiThread(apply)

    async def _setPlan(self, payload: dict) -> dict:
        operation = str(payload.get("operation", payload.get("command", ""))).lower()
        rawAction = str(payload.get("action", "")).lower()
        if rawAction in {"set", "clear"}:
            operation = rawAction
            rawAction = str(payload.get("planAction", payload.get("value", ""))).lower()
        elif not operation:
            operation = "clear" if rawAction in {"", "none", "clear"} else "set"
        actions = {
            "shutdown": PlanAction.SHUTDOWN,
            "restart": PlanAction.RESTART,
            "sleep": PlanAction.SLEEP,
            "quit": PlanAction.QUIT,
            "open_file": PlanAction.OPEN_FILE,
        }

        def apply():
            if operation == "clear":
                self._plan.clear()
                return self._planData()
            if operation != "set" or rawAction not in actions:
                raise ApiError("不支持的计划任务操作")
            filePath = str(payload.get("filePath", ""))
            if actions[rawAction] == PlanAction.OPEN_FILE:
                if not filePath:
                    raise ApiError("请选择计划打开的文件")
                path = Path(filePath).resolve()
                roots = authorizedRoots()
                if not containedBy(path, roots) or not path.exists():
                    raise ApiError("计划打开的文件不在授权目录中", 403)
                filePath = str(path)
            self._plan.set(actions[rawAction], filePath)
            return self._planData()

        return {"ok": True, "plan": await self._onUiThread(apply)}

    async def _runtimeById(self, payload: dict):
        runtimeId = str(payload.get("id", payload.get("runtimeId", "")))
        runtimes = await self._onUiThread(self._featureService.runtimes)
        runtime = next((item for item in runtimes if item.runtimeId == runtimeId), None)
        if runtime is None:
            raise ApiError("运行时不存在", 404)
        return runtime

    def _runtimeData(self, runtime) -> dict:
        state = self._runtimeStates.get(runtime.runtimeId, {})
        return {
            "id": runtime.runtimeId,
            "name": str(runtime.name),
            "title": str(runtime.title),
            "description": str(runtime.description),
            "path": str(runtime.path()),
            "canInstall": bool(runtime.canInstall),
            "isAppManaged": bool(runtime.isAppManaged()),
            "installing": bool(state.get("installing", False)),
            "progress": state.get("progress", 0),
            "error": str(state.get("error", "")),
            "version": str(state.get("version", "")),
            "detail": str(state.get("detail", "")),
            "latestVersion": str(state.get("latestVersion", "")),
        }

    async def _runtimes(self) -> dict:
        runtimes = await self._onUiThread(self._featureService.runtimes)
        return {"runtimes": [self._runtimeData(runtime) for runtime in runtimes]}

    async def _runtimeAction(self, action: str, payload: dict) -> dict:
        runtime = await self._runtimeById(payload)
        runtimeId = runtime.runtimeId
        state = self._runtimeStates.setdefault(runtimeId, {})
        if action == "probe":
            versionInfo = await runtime.probeVersion()
            latestVersion = ""
            if runtime.isAppManaged():
                try:
                    latestVersion = await runtime.fetchLatestVersion()
                except Exception:
                    latestVersion = ""
            state.update({
                "version": versionInfo.version,
                "detail": versionInfo.detail,
                "latestVersion": latestVersion,
                "error": "",
            })
            return {"ok": True, "runtime": self._runtimeData(runtime)}
        if action == "delete":
            if state.get("installing"):
                raise ApiError("该运行时正在安装", 409)
            if not runtime.isAppManaged():
                raise ApiError("只能删除由应用管理的运行时")
            await self._onUiThread(runtime.delete)
            state.clear()
            return {"ok": True, "runtime": self._runtimeData(runtime)}
        if action == "install":
            if state.get("installing"):
                raise ApiError("该运行时正在安装", 409)
            if not runtime.canInstall:
                raise ApiError("该运行时不支持一键安装")
            version = str(payload.get("version", state.get("latestVersion", "")) or "")
            state.update({"installing": True, "progress": 0, "error": ""})

            def onProgress(progress):
                state["progress"] = max(0, min(100, int(progress)))

            try:
                await runtime.install(version, onProgress)
                if not runtime.isAppManaged():
                    raise RuntimeError(f"安装后未找到 {runtime.name}")
            except Exception as e:
                state.update({"installing": False, "error": str(e)})
                raise ApiError(f"运行时安装失败：{e}") from e
            state.update({"installing": False, "progress": 100, "error": ""})
            return {"ok": True, "runtime": self._runtimeData(runtime)}
        raise ApiError("不支持的运行时操作")

    async def _api(self, method: str, path: str, query: dict, payload: dict) -> tuple[int, dict]:
        if method == "GET" and path == "/api/state":
            return 200, await self._state()
        if method == "GET" and path == "/api/folders":
            includeFiles = query.get("files", [""])[0].lower() in {"1", "true"}
            return 200, self._folderListing(query.get("path", [""])[0], includeFiles)
        if method == "GET" and path == "/api/updates":
            return 200, self._updatesStatus()
        if method == "GET" and path == "/api/draft":
            return 200, await self._getDraft()
        if method == "GET" and path == "/api/tasks/detail":
            return 200, await self._onUiThread(self._taskDetail, query.get("id", [""])[0])
        if method == "GET" and path == "/api/categories":
            return 200, await self._categories()
        if method == "GET" and path == "/api/config":
            return 200, await self._onUiThread(self._configData)
        if method == "GET" and path == "/api/runtimes":
            return 200, await self._runtimes()
        if method == "POST" and path == "/api/batch":
            return 200, await self._batch(payload)
        if method == "POST" and path == "/api/draft/urls":
            return 200, await self._setDraftUrls(payload)
        if method == "POST" and path == "/api/draft/item":
            return 200, await self._editDraftItem(payload)
        if method == "POST" and path == "/api/draft/refresh":
            return 200, await self._refreshDraft(payload)
        if method == "POST" and path == "/api/draft/confirm":
            return 200, await self._confirmDraft(payload)
        if method == "POST" and path == "/api/draft/clear":
            return 200, await self._clearDraft()
        if method == "POST" and path == "/api/draft/import":
            return 200, await self._importDraft(payload)
        if method == "POST" and path == "/api/tasks":
            return 200, await self._addTask(payload)
        if method == "POST" and path == "/api/tasks/action":
            return 200, await self._taskAction(payload)
        if method == "POST" and path == "/api/tasks/edit":
            return 200, await self._editTask(payload)
        if method == "POST" and path.startswith("/api/categories/"):
            action = path.removeprefix("/api/categories/")
            if action in {"add", "update", "delete", "reset", "reorder"}:
                return 200, await self._categoryAction(action, payload)
        if method == "POST" and path == "/api/config":
            return 200, await self._setConfig(payload)
        if method == "POST" and path == "/api/plan":
            return 200, await self._setPlan(payload)
        if method == "POST" and path.startswith("/api/runtimes/"):
            action = path.removeprefix("/api/runtimes/")
            if action in {"probe", "install", "delete"}:
                return 200, await self._runtimeAction(action, payload)
        if method == "POST" and path == "/api/update/check":
            kind = str(payload.get("kind", "program"))
            return 202, self._startPkgCheck(kind)
        if method == "POST" and path == "/api/update/apply":
            kind = str(payload.get("kind", "program"))
            return 200, {"ok": self._startPkgUpgrade(kind), "updates": self._updatesStatus()}
        if method == "POST" and path == "/api/deleted/clear":
            await self._onUiThread(self._clearDeletedTasks)
            return 200, {"ok": True}
        if method == "POST" and path == "/api/deleted/delete":
            rawIds = payload.get("ids")
            if rawIds is None:
                rawIds = [payload.get("id", "")]
            ids = [str(item) for item in rawIds if str(item)] if isinstance(rawIds, list) else []
            await self._onUiThread(self._deleteDeletedRecords, ids)
            return 200, {"ok": True}
        if method == "POST" and path == "/api/deleted/delete-files":
            rawIds = payload.get("ids")
            if rawIds is None:
                rawIds = [payload.get("id", "")]
            ids = [str(item) for item in rawIds if str(item)] if isinstance(rawIds, list) else []
            result = await self._onUiThread(self._deleteDeletedFiles, ids)
            return 200, result
        raise ApiError("接口不存在", 404)

    async def _receiveUpload(self, reader, query, length: int) -> tuple[int, dict]:
        """接收浏览器上传的本地文件，写入应用数据目录下的 imports/。"""
        rawName = query.get("name", [""])[0]
        name = os.path.basename(str(rawName).replace("\\", "/")).strip()
        if not name or name in {".", ".."}:
            raise ApiError("文件名无效")
        if length <= 0:
            raise ApiError("上传内容为空")
        if length > MAX_UPLOAD:
            raise ApiError("文件过大，单个文件不能超过 2 GB", 413)
        extensions = await self._supportedExtensions()
        if extensions and not any(name.lower().endswith(extension) for extension in extensions):
            raise ApiError(f"不支持导入该文件类型：{name}")
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        target = UPLOAD_DIR / name
        if target.exists():
            target = UPLOAD_DIR / f"{int(time.time() * 1000)}-{name}"
        tmp = target.with_name(target.name + ".part")
        remaining = length
        try:
            with open(tmp, "wb") as handle:
                while remaining > 0:
                    chunk = await reader.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ApiError("上传中断，请重试")
                    handle.write(chunk)
                    remaining -= len(chunk)
            tmp.replace(target)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
        self._pruneUploads()
        logger.info("飞牛导入：已接收上传文件 {}（{} 字节）", target.name, length)
        return 200, {"path": str(target), "name": target.name, "size": length}

    def _pruneUploads(self, maxAge: int = 7 * 24 * 3600) -> None:
        now = time.time()
        try:
            for item in UPLOAD_DIR.iterdir():
                if item.is_file() and now - item.stat().st_mtime > maxAge:
                    item.unlink(missing_ok=True)
        except OSError:
            pass

    async def _handleClient(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            method, target, _ = lines[0].split(" ", 2)
            headers = {}
            for line in lines[1:]:
                name, separator, value = line.partition(":")
                if separator:
                    headers[name.lower()] = value.strip()
            length = int(headers.get("content-length", "0"))
            if length < 0:
                raise ApiError("请求过大", 413)
            parsed = urlsplit(target)
            path = parsed.path
            if method == "POST" and path == "/api/upload":
                status, data = await self._receiveUpload(reader, parse_qs(parsed.query), length)
                await self._send(
                    writer, status,
                    json.dumps(jsonValue(data), ensure_ascii=False).encode("utf-8"),
                    "application/json; charset=utf-8",
                )
                return
            if length > MAX_BODY:
                raise ApiError("请求过大", 413)
            body = await reader.readexactly(length) if length else b""
            if path.startswith("/api/"):
                try:
                    payload = json.loads(body) if body else {}
                    if not isinstance(payload, dict):
                        raise ValueError
                except (ValueError, UnicodeDecodeError) as e:
                    raise ApiError("JSON 请求格式错误") from e
                status, data = await self._api(method, path, parse_qs(parsed.query), payload)
                await self._send(
                    writer, status,
                    json.dumps(jsonValue(data), ensure_ascii=False).encode("utf-8"),
                    "application/json; charset=utf-8",
                )
            elif method == "GET" and path in STATIC_FILES:
                filename, contentType = STATIC_FILES[path]
                filePath = self._webDir / filename
                if not filePath.is_file():
                    raise ApiError("页面文件不存在", 404)
                await self._send(writer, 200, filePath.read_bytes(), contentType)
            else:
                raise ApiError("页面不存在", 404)
        except ApiError as e:
            await self._send(writer, e.status,
                             json.dumps({"error": str(e)}, ensure_ascii=False).encode("utf-8"),
                             "application/json; charset=utf-8")
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError, ValueError):
            pass
        except Exception as e:
            logger.opt(exception=e).error("飞牛 Web 请求处理失败")
            await self._send(writer, 500,
                             json.dumps({"error": str(e)}, ensure_ascii=False).encode("utf-8"),
                             "application/json; charset=utf-8")
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionError:
                pass

    async def _send(self, writer, status: int, body: bytes, contentType: str) -> None:
        reason = {
            200: "OK", 202: "Accepted", 400: "Bad Request", 403: "Forbidden",
            404: "Not Found", 409: "Conflict", 413: "Content Too Large",
            500: "Internal Server Error",
        }.get(status, "OK")
        head = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: {contentType}\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Cache-Control: no-store\r\n"
            "X-Content-Type-Options: nosniff\r\n"
            "Connection: close\r\n\r\n"
        ).encode("latin-1")
        writer.write(head + body)
        await writer.drain()
