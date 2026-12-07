/** 收藏集合的一份快照（lossless JSON 友好）。 */
export interface FavoritesSnapshot {
    /** 按收藏顺序排列的 session id（最新收藏在尾部）。 */
    sessionIds: string[];
    /** 最后一次成功变更的时间戳（毫秒）；没有变更时为 0。 */
    updatedAt: number;
}
/** 收藏变更的监听签名（HTTP 路由/测试用；不需要实时推送）。 */
export type FavoritesListener = (snapshot: FavoritesSnapshot) => void;
export declare class FavoritesStore {
    private readonly ids;
    private readonly listeners;
    private readonly filePath;
    private updatedAt;
    private loaded;
    private loading;
    private writeQueue;
    constructor(filePath?: string);
    /** 加载一次（幂等，并发调用共享同一个 promise）。 */
    load(): Promise<void>;
    /** 等待首次加载完成。 */
    ready(): Promise<void>;
    /** 当前收藏快照。 */
    snapshot(): Promise<FavoritesSnapshot>;
    /** 收藏 id 列表（收藏顺序，最新在尾部）。 */
    list(): Promise<string[]>;
    /** 某个会话是否已收藏。 */
    has(sessionId: string): Promise<boolean>;
    /**
     * 收藏 / 取消收藏（幂等）。
     * @param sessionId 目标会话；空字符串拒绝。
     * @param favorite true 收藏（默认），false 取消。
     */
    set(sessionId: string, favorite?: boolean): Promise<FavoritesSnapshot>;
    /** 订阅变更（返回取消订阅函数）。 */
    subscribe(listener: FavoritesListener): () => void;
    private emit;
    /** 串行落盘：前一次写失败不会卡住后续写入。 */
    private persist;
}
