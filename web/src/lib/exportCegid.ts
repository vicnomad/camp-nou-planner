/**
 * Export schedule to Cegid .xlsx format.
 * One sheet "Cuadrante", no header row, all values as TEXT.
 */
import type { Employee, SolveResult, DayKey, DepartmentParams } from "./types";
import { DAYS_KEYS } from "./types";
import { fiscalWeekNumber } from "./week";
import { weekComplSplit } from "./weekCompl";
import { editedDaysOf, type ScheduleEdits } from "./schedule";
import { contractDist } from "@/lib/contract";

// Code → color mapping for DIA column
const CODE_COLORS: Record<string, string> = {
  VCN: "FFF5E6C7", VAA: "FFF5E6C7", FRC: "FFD8F1E7", DEC: "FFDBE7FB",
  BJA: "FFFDEAEA", DLB: "FFF0F0F0", IP2: "FFE7E0FB",
};
const DEFAULT_CODE_BG = "FFFFFFFF";

function fmtHM(hours: number): string {
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  return `${h}:${String(m).padStart(2, "0")}`;
}

// Base horaria diaria por contrato semanal (Visual Time / Cegid)
const VT_DAILY_BASE: Record<number, number> = {8:4,12:4,16:4,20:5,25:5,30:6,35:7,40:8};
function vtDailyBase(weekly: number): number {
  return VT_DAILY_BASE[weekly] ?? Math.max(1, Math.round(weekly / 5));
}

// Reparte el normal semanal (ya ajustado por FES = split.norm) entre los días
// trabajados con bases REDONDAS. compl[d] = horas del día - normal[d].
// Solo formato de export; NO replica ni sustituye la lógica del planner.
function vtWholeHourSplit(
  counted: Record<string, number>,  // horas contadas por día trabajado
  totalNormal: number,              // = split.norm
  weekly: number
): { normal: Record<string, number>; compl: Record<string, number> } {
  const days = Object.keys(counted);
  const base = vtDailyBase(weekly);
  const normal: Record<string, number> = {};
  for (const d of days) normal[d] = Math.min(Math.floor(counted[d]), base);
  let sum = 0; for (const d of days) sum += normal[d];
  const target = Math.round(totalNormal);
  if (sum < target) {                 // repartir normal restante en horas enteras (días largos primero)
    let left = target - sum, guard = 1000;
    while (left >= 1 && guard-- > 0) {
      let best: string | null = null, room = 0;
      for (const d of days) { const r = Math.floor(counted[d]) - normal[d]; if (r >= 1 && r > room) { room = r; best = d; } }
      if (!best) break; normal[best] += 1; left -= 1;
    }
  } else if (sum > target) {           // más días que los que cubre el contrato -> quitar enteras, reparto uniforme
    let rem = sum - target, guard = 1000;
    while (rem >= 1 && guard-- > 0) {
      let best: string | null = null, mx = -1;
      for (const d of days) { if (normal[d] > mx && normal[d] >= 1) { mx = normal[d]; best = d; } }
      if (!best) break; normal[best] -= 1; rem -= 1;
    }
  }
  const compl: Record<string, number> = {};
  for (const d of days) compl[d] = +(counted[d] - normal[d]).toFixed(2);
  return { normal, compl };
}

export async function exportCegidXlsx(
  deptName: string,
  employees: Employee[],
  schedule: SolveResult,
  weekMonday: string,
  params: DepartmentParams,
  edits: ScheduleEdits,
) {
  const ExcelJS = (await import("exceljs")).default;
  const { saveAs } = await import("file-saver");

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1", {
    views: [{ state: "frozen", xSplit: 2, ySplit: 2 }],
  });

  const arialFont = { name: "Arial", size: 9 };
  const arialSmall = { name: "Arial", size: 8 };

  // Column widths: A=26, B=13, then per day 5 cols: 6, 8, 8, 11, 11
  const colWidths = [26, 13];
  for (let i = 0; i < 7; i++) colWidths.push(6, 8, 8, 11, 11);
  colWidths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });

  // Fila 1 vacía (VT). Fila 2: fechas REALES (valor fecha) en la columna DIA de cada día.
  const dateRow = ws.getRow(2);
  dateRow.height = 14;
  const [wmY, wmM, wmD] = weekMonday.split("-").map(Number);
  for (let di = 0; di < 7; di++) {
    const col = 3 + di * 5;
    const d = new Date(Date.UTC(wmY, wmM - 1, wmD + di, 0, 0, 0));
    const cell = dateRow.getCell(col);
    cell.value = d;
    cell.numFmt = "mm-dd-yy";
    cell.font = { ...arialSmall, bold: true, color: { argb: "FF5A657C" } };
    cell.alignment = { horizontal: "center" };
  }

  // Employee rows (row 2+)
  const sorted = [...employees].sort((a, b) => a.name.localeCompare(b.name));

  sorted.forEach((emp, ri) => {
    const row = ws.getRow(ri + 3);
    row.height = 13;
    const hpd = contractDist(emp.weekly_hours, params).hpd;
    // Weekly split: normales = min(Σ_semana, contrato); el exceso recae en los días editados a mano.
    const split = weekComplSplit(schedule.schedule?.[emp.id], emp.weekly_hours, hpd, editedDaysOf(edits, emp.id));

    // Reparto en horas ENTERAS para VT (solo formato): días trabajados = los que se pintan como turno normal.
    // counted = horas contables (físicas − descanso) = norm + compl del planner.
    const counted: Record<string, number> = {};
    for (const d of DAYS_KEYS) {
      const e = schedule.schedule?.[emp.id]?.[d];
      if (e && e.code === "normal" && e.start) counted[d] = split.days[d].norm + split.days[d].compl;
    }
    const vt = vtWholeHourSplit(counted, split.norm, emp.weekly_hours);

    // A = name
    const cA = row.getCell(1);
    cA.value = emp.name;
    cA.font = { ...arialFont, bold: true };

    // B = DNI
    const cB = row.getCell(2);
    cB.value = emp.dni ?? "";
    cB.font = arialSmall;

    // Per day
    for (let di = 0; di < 7; di++) {
      const d = DAYS_KEYS[di] as DayKey;
      const entry = schedule.schedule?.[emp.id]?.[d];
      const baseCol = 3 + di * 5;

      const cDia = row.getCell(baseCol);
      const cEnt = row.getCell(baseCol + 1);
      const cEnt2 = row.getCell(baseCol + 2);
      const cOrd = row.getCell(baseCol + 3);
      const cComp = row.getCell(baseCol + 4);

      // Default font
      [cDia, cEnt, cEnt2, cOrd, cComp].forEach(c => { c.font = arialSmall; c.alignment = { horizontal: "center" }; });

      if (!entry || entry.code === "off") {
        // Day off
        cDia.value = "DLB";
        cEnt.value = "0:00"; cEnt2.value = "";
        cOrd.value = "0:00"; cComp.value = "";
        cDia.fill = { type: "pattern", pattern: "solid", fgColor: { argb: CODE_COLORS.DLB } };
      } else if (entry.code === "normal" && entry.start) {
        // Working — weekly split for this day
        const { hours } = split.days[d];
        const normH = vt.normal[d];
        const complH = vt.compl[d];
        const hasCompl = complH > 0.01;

        cDia.value = hasCompl ? "IP2" : (Math.abs(normH - 8) < 0.01 ? "8HI" : `${hours}h`);
        cEnt.value = entry.start;
        cEnt2.value = entry.start;
        cOrd.value = fmtHM(normH);
        cComp.value = complH > 0.01 ? fmtHM(complH) : "";

        if (hasCompl) {
          cDia.fill = { type: "pattern", pattern: "solid", fgColor: { argb: CODE_COLORS.IP2 } };
          cDia.font = { ...arialSmall, bold: true, color: { argb: "FF5B32B0" } };
        }
        if (complH > 0.01) {
          cComp.font = { ...arialSmall, bold: true, color: { argb: "FFA50044" } };
        }
      } else if (entry.code.toUpperCase() === "BJA") {
        // VisualTime no acepta el código BJA: se exporta como turno normal (entrada 09:00, horas de contrato).
        // La baja justificada se marca a mano en VisualTime.
        cDia.value = `${hpd}h`;
        cEnt.value = "09:00"; cEnt2.value = "09:00";
        cOrd.value = fmtHM(hpd); cComp.value = "";
      } else {
        // Absence (VCN, etc.)
        const code = entry.code.toUpperCase();
        cDia.value = code;
        cEnt.value = "0:00"; cEnt2.value = "";
        cOrd.value = "0:00"; cComp.value = "";
        cDia.fill = { type: "pattern", pattern: "solid", fgColor: { argb: CODE_COLORS[code] ?? DEFAULT_CODE_BG } };
        cDia.font = { ...arialSmall, bold: true };
      }
    }
  });

  // Thin borders on all used cells
  const thin = { style: "thin" as const, color: { argb: "FFE0E0E0" } };
  const lastRow = sorted.length + 2;
  const lastCol = 2 + 7 * 5;
  for (let r = 2; r <= lastRow; r++) {
    for (let c2 = 1; c2 <= lastCol; c2++) {
      ws.getRow(r).getCell(c2).border = { top: thin, bottom: thin, left: thin, right: thin };
    }
  }

  // Generate and save
  const wn = fiscalWeekNumber(weekMonday);
  const yr = new Date(weekMonday + "T00:00:00").getFullYear();
  const fileName = `Cegid_${deptName.replace(/[^a-zA-Z0-9]/g, "_")}_Sem${wn}_${yr}.xlsx`;

  const buf = await wb.xlsx.writeBuffer();
  saveAs(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), fileName);
}
