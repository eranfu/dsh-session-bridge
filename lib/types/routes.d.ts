/**
 * 收藏集合的同源 HTTP 面：浏览器半（`client/index.js`）用它读写收藏，
 * 与 host 的 `session_bridge_favorite` 工具共用同一个 `FavoritesStore`。
 *
 * 为什么需要这条路由：DSH 的静态 Client 插件没有到达自定义 host 服务的 RPC 通道
 * （`host.call` 只属于动态 package，`ctx.remote.*` 只暴露官方生成的命名空间），
 * 而收藏状态必须由 host 持久化、又要在每次渲染会话行时读取。最小可用的复用点
 * 就是 `ctx.webServer.register()` 注册一条同源 JSON 路由。
 *
 * 安全边界与官方路由一致：
 *  - 有 `connection` 服务时走 `requestRejection(req)`（Origin/Host 信任 + 浏览器 cookie）；
 *  - 没有该服务（非 Web 组合）时只放行回环地址，绝不对局域网开放；
 *  - body 限 4 KiB、只接受 JSON、响应 `no-store`。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { FavoritesStore } from './favorites.ts';
/** 收藏路由的绝对路径（浏览器半按同源相对路径拼它）。 */
export declare const FAVORITES_ROUTE_PATH = "/session-bridge/favorites";
/** 插件设置路由的绝对路径（设置页读写 autoArchive* / loopGuard）。 */
export declare const SETTINGS_ROUTE_PATH = "/session-bridge/settings";
interface IncomingLike {
    method?: string;
    headers: Record<string, string | string[] | undefined>;
    socket?: {
        remoteAddress?: string;
    };
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}
interface OutgoingLike {
    statusCode: number;
    setHeader(name: string, value: string): void;
    end(body?: string): void;
}
/** 回环地址判定（无 connection 服务时的唯一放行面）。 */
export declare function isLoopbackAddress(address: string | undefined): boolean;
/**
 * 一条请求的完整处理（导出供测试直接驱动，无需真实 HTTP server）。
 * @returns 已写出的 HTTP 状态码。
 */
export declare function handleFavoritesRequest(host: unknown, favorites: FavoritesStore, req: IncomingLike, res: OutgoingLike): Promise<number>;
/** 设置页面读到的一份配置快照（全部是 volatile 字段的当前生效值）。 */
export interface PluginSettingsSnapshot {
    autoArchive: boolean;
    autoArchiveDays: number;
    autoArchiveExclude: string;
    loopGuard: boolean;
}
/** 设置路由的读写能力：读走 volatile 引用，写走 configEditor（与 /cot-loop 同一条路径）。 */
export interface SettingsRouteDeps {
    read(): PluginSettingsSnapshot;
    write(patch: Record<string, unknown>): Promise<{
        ok: boolean;
        message: string;
    }>;
    /** 本部署是否接受写回（没有 configEditor 时设置页只能展示）。 */
    writable(): boolean;
}
/**
 * 设置路由：设置页的「会话归档」页读写插件配置。
 *
 * 只接受四个 volatile 字段；非法值整个请求拒绝（400），不做"部分成功"，
 * 否则设置页的保存按钮无法判断哪一项没写进去。写回失败（例如被更高层配置覆盖）
 * 返回 200 + `ok: false`，因为那不是请求格式问题，UI 要显示原因。
 */
export declare function handleSettingsRequest(host: unknown, deps: SettingsRouteDeps, req: IncomingLike, res: OutgoingLike): Promise<number>;
/**
 * 注册收藏与设置两条同源路由。
 *
 * `webServer` 是可选能力：在 headless / CLI 组合里不存在，此时静默跳过
 * （收藏仍可由 `session_bridge_favorite` 工具维护，自动归档照常读取；设置页在
 * 没有 Web UI 时也没有意义）。
 */
export declare function registerBridgeRoutes(ctx: Context, deps: {
    favorites: FavoritesStore;
    settings?: SettingsRouteDeps;
}): void;
export {};
