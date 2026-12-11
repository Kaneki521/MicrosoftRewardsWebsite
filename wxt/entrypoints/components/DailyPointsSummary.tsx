import type { DailyPointsView } from '@/entrypoints/hooks/useDailyPoints';

interface DailyPointsSummaryProps {
    points: DailyPointsView;
    // 只在轮次结束后显示：它统计的是「今天到目前为止」，不是本轮。
    visible: boolean;
}

const CLOCK = new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});

// 任务进度卡片最下面的一条：今天账号实际增加了多少分。
// 数字来自账号总分（balance）的差值——offer 的 progress 全是旧值，不能用来统计。
function DailyPointsSummary({ points, visible }: DailyPointsSummaryProps) {
    if (!visible || !points.isLoaded) return null;

    if (!points.available) {
        return (
            <p className="daily-points" role="status">
                今日积分：暂无数据（本轮还没读到账号总分）
            </p>
        );
    }

    const since = points.since > 0 ? CLOCK.format(points.since) : null;
    return (
        <p className="daily-points" role="status">
            <span className="daily-points-label">今日积分</span>
            <span className="daily-points-value">+{points.earned}</span>
            <span className="daily-points-detail">
                {points.baseline.toLocaleString('zh-CN')} → {points.current.toLocaleString('zh-CN')}
                {since ? `（自 ${since} 首次读取）` : ''}
            </span>
        </p>
    );
}

export default DailyPointsSummary;