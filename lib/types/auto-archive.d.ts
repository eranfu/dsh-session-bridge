import type { ArchivePolicy } from './config.ts';
import type { FavoritesStore } from './favorites.ts';
/** 一轮归档的间隔：1 小时（用户要求“每一小时执行一次”）。 */
export declare const AUTO_ARCHIVE_INTERVAL_MS = 3600000;
/** 插件启动后的首轮延迟：给宿主把持久化列表读热。 */
export declare const AUTO_ARCHIVE_INITIAL_DELAY_MS = 60000;
/** 单轮最多归档多少个，避免一次性隐藏大量历史会话、也避免长时间占用 domain 写队列。 */
export declare const AUTO_ARCHIVE_BATCH_LIMIT = 200;
/** 一天的毫秒数。 */
export declare const AUTO_ARCHIVE_DAY_MS = 86400000;
/** 会话持久化快照里本模块用到的结构面（不引入新的 peer 依赖）。 */
export interface AutoArchiveSnapshot {
    header: {
        id: string;
        createdAt?: number;
        origin?: string;
        [key: string]: unknown;
    };
    location?: {
        path?: string;
    };
    [key: string]: unknown;
}
/** 会话持久化服务的最小结构面。 */
export interface AutoArchiveSessionSource {
    list(): Promise<readonly AutoArchiveSnapshot[]>;
}
/** workspace registry 的最小结构面。 */
export interface AutoArchiveRegistry {
    readonly archivedSessionIds: readonly string[];
    /** 0.2.x 起提供；旧 harness 缺失时按“没有置顶”处理。 */
    readonly pinnedSessionIds?: readonly string[];
    archiveSession(sessionId: string): Promise<void>;
}
/** 自动归档依赖（全部可注入，便于纯测试）。 */
export interface AutoArchiveDeps {
    /** volatile 配置策略：每轮实时读取。 */
    policy: ArchivePolicy;
    /** 收藏集合。 */
    favorites: Pick<FavoritesStore, 'list'>;
    /** 会话持久化。 */
    persistence: AutoArchiveSessionSource;
    /** workspace registry。 */
    workspaceRegistry: AutoArchiveRegistry;
    /** 当前 live 的会话 id 集合（活跃会话不归档）。 */
    liveSessionIds: () => Iterable<string>;
    /** 计算一个会话的最后活动时间；返回 undefined 表示无法判定。 */
    lastActivityAt?: (snapshot: AutoArchiveSnapshot) => Promise<number | undefined>;
    /** 当前时间。 */
    now?: () => number;
    /** 日志出口。 */
    log?: (line: string) => void;
}
/** 跳过原因的计数键。 */
export type AutoArchiveSkipReason = 'subagent' | 'archived' | 'favorite' | 'exclude' | 'pinned' | 'live' | 'unknown-time' | 'not-old-enough' | 'active' | 'error';
/** 一轮归档的结果（lossless JSON 友好，测试与日志共用）。 */
export interface AutoArchiveReport {
    at: number;
    enabled: boolean;
    /** 上一轮尚未结束时本轮被跳过。 */
    busy: boolean;
    days: number;
    scanned: number;
    /** 本轮成功归档的 session id。 */
    archived: string[];
    /** 各类跳过原因计数。 */
    skipped: Partial<Record<AutoArchiveSkipReason, number>>;
    /** 单条归档失败（含宿主报告 active 的情况）。 */
    failures: Array<{
        sessionId: string;
        message: string;
    }>;
    /** 是否因为单轮上限而截断了候选。 */
    truncated: boolean;
}
/** 一个待归档候选。 */
export interface AutoArchiveCandidate {
    sessionId: string;
    lastActivityAt: number;
}
/** 候选选择结果。 */
export interface AutoArchiveSelection {
    candidates: AutoArchiveCandidate[];
    scanned: number;
    skipped: Partial<Record<AutoArchiveSkipReason, number>>;
    truncated: boolean;
}
/** 定时器接口（由插件 ctx 或测试桩提供）。 */
export interface AutoArchiveScheduler {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
    setTimeout?(callback: () => void, ms: number): unknown;
    clearTimeout?(handle: unknown): void;
}
/** 默认的最后活动时间：日志文件 mtime，缺失/失败回退会话创建时间。 */
export declare function defaultLastActivityAt(snapshot: AutoArchiveSnapshot): Promise<number | undefined>;
/**
 * 选出本轮要归档的会话（纯读，不写归档集合）。
 *
 * 阈值语义与 `isStalled` 一致：**严格大于** —— 最后活动“正好 N 天前”不归档，
 * 超过 N 天才归档。
 */
export declare function selectAutoArchiveCandidates(deps: AutoArchiveDeps, at?: number, limit?: number): Promise<AutoArchiveSelection>;
/** 每小时批量归档的执行器。 */
export declare class AutoArchiver {
    private readonly deps;
    private scheduler;
    private intervalHandle;
    private initialHandle;
    private running;
    private disposed;
    private readonly intervalMs;
    private readonly initialDelayMs;
    private readonly batchLimit;
    private readonly log;
    constructor(deps: AutoArchiveDeps, options?: {
        intervalMs?: number;
        initialDelayMs?: number;
        batchLimit?: number;
        log?: (line: string) => void;
    });
    /** 注册定时器（幂等）。首轮延迟执行，之后按间隔执行。 */
    start(scheduler: AutoArchiveScheduler): void;
    /** 停止调度（插件卸载）。 */
    dispose(): void;
    /** 执行一轮（测试可直接调用；running 防重入）。 */
    tick(): Promise<AutoArchiveReport>;
}
