import type { ReportType } from '../types';

export const REPORT_TYPES: Record<ReportType, { label: string; emoji: string; color: string; ttlMin: number; spoken: string }> = {
  police:   { label: 'Police',       emoji: '👮', color: '#3b82f6', ttlMin: 30,        spoken: 'Police reported ahead' },
  accident: { label: 'Crash',        emoji: '💥', color: '#ef4444', ttlMin: 45,        spoken: 'Crash reported ahead' },
  hazard:   { label: 'Hazard',       emoji: '⚠️', color: '#f59e0b', ttlMin: 60,        spoken: 'Hazard reported ahead' },
  traffic:  { label: 'Traffic jam',  emoji: '🚗', color: '#f97316', ttlMin: 20,        spoken: 'Traffic jam ahead' },
  closure:  { label: 'Road closed',  emoji: '🚧', color: '#dc2626', ttlMin: 360,       spoken: 'Road closure reported ahead' },
  camera:   { label: 'Speed camera', emoji: '📷', color: '#8b5cf6', ttlMin: 60 * 24 * 30, spoken: 'Speed camera ahead' },
};

export const REPORT_ORDER: ReportType[] = ['police', 'accident', 'hazard', 'traffic', 'closure', 'camera'];
