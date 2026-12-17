export function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtDuration(ms) {
  if (typeof ms !== 'number' || Number.isNaN(ms)) return '-';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function fmtBytes(bytes) {
  if (typeof bytes !== 'number' || Number.isNaN(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function statusClass(status) {
  switch (status) {
    case 'success':
    case 'captured':
    case 'completed':
      return 'success';
    case 'partial':
    case 'no_events':
    case 'warn':
      return 'partial';
    case 'blocked':
    case 'failed':
    case 'danger':
      return 'blocked';
    case 'timeout':
    case 'cancelled':
    case 'running':
    case 'cancelling':
      return 'timeout';
    default:
      return 'neutral';
  }
}

export function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}
