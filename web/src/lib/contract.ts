// Distribución contrato semanal → (días, horas/día). Espejo de PARTTIME_BASES del solver.
// parttime_bases se podrá configurar por departamento (Fase 2); hoy usa el default.
export const HOURS_OPTIONS = [8, 12, 16, 20, 25, 30, 35, 40];

const DEFAULT_PARTTIME_BASES: Record<number, [number, number]> = { 8: [2, 4], 12: [2, 6], 16: [4, 4] };

export function contractDist(
  weeklyHours: number,
  params?: { days_per_week?: number; parttime_bases?: Record<number, [number, number]> },
): { days: number; hpd: number } {
  const table = { ...DEFAULT_PARTTIME_BASES, ...(params?.parttime_bases ?? {}) };
  const pb = table[weeklyHours];
  if (pb) return { days: pb[0], hpd: pb[1] };
  const dpw = params?.days_per_week ?? 5;
  return { days: dpw, hpd: weeklyHours / dpw };
}

export function validDays(weeklyHours: number): number[] {
  const out: number[] = [];
  for (let d = 1; d <= 6; d++) {
    if (weeklyHours % d === 0) {
      const hpd = weeklyHours / d;
      if (hpd >= 2 && hpd <= 9) out.push(d);
    }
  }
  return out;
}
