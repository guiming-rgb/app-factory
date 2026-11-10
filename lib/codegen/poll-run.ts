/**
 * 等一条生成记录结束：每隔 interval 查一次，直到完成、失败或超过 timeout。
 * 上一次还没查完就跳过这一拍；查询出错（网络抖动）下一拍再查。返回停止函数
 */
export function pollRunUntilDone<T extends { status: string }>(options: {
  fetchRun: () => Promise<T>;
  onDone: (run: T) => void;
  onTimeout: () => void;
  interval: number;
  timeout: number;
  now?: () => number;
}): () => void {
  const now = options.now ?? Date.now;
  const startedAt = now();
  let busy = false;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const run = await options.fetchRun();
      if (stopped) return;
      if (run.status === "completed" || run.status === "failed") {
        stop();
        options.onDone(run);
        return;
      }
    } catch {
      /* 下一拍再查 */
    } finally {
      busy = false;
    }
    if (!stopped && now() - startedAt >= options.timeout) {
      stop();
      options.onTimeout();
    }
  }, options.interval);
  return stop;
}
