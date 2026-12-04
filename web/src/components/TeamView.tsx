"use client";

import { useState, useMemo, useRef } from "react";
import { db } from "@/lib/firebase";
import { doc, setDoc, deleteDoc } from "firebase/firestore";
import type { Department, Employee, Absence } from "@/lib/types";
import { DAYS_KEYS, DAY_SHORT, DEFAULT_ABSENCE_TYPES } from "@/lib/types";
import { weekIsoId, fiscalWeekNumber } from "@/lib/week";
import type { WeekOverride, StandingEntry } from "@/app/page";
import { HOURS_OPTIONS, contractDist } from "@/lib/contract";

interface Props {
  department: Department;
  employees: Employee[];
  departments: Department[];
  showToast: (msg: string) => void;
  weekMonday: string;
  weekOverrides: Record<string, WeekOverride>;
  effectiveOverrides: Record<string, WeekOverride>;
  onOverridesChange: (o: Record<string, WeekOverride>) => void;
  standingOverrides: Record<string, StandingEntry[]>;
  onStandingChange: (o: Record<string, StandingEntry[]>) => void;
}

const AVAIL_OPTIONS: { value: Employee["availability"]; label: string }[] = [
  { value: "M", label: "Mañana" },
  { value: "T", label: "Tarde" },
  { value: "F", label: "Completa" },
];

function initials(name: string) {
  return name.split(",")[0].slice(0, 2).toUpperCase();
}

// HH:MM ↔ minutos (para la franja de disponibilidad personalizada).
function tmin(t: string): number { const [h, m] = t.split(":").map(Number); return h * 60 + m; }
function mhm(m: number): string { return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; }

function vacDaysCount(absences: Absence[]): number {
  return absences
    .filter((a) => a.type === "vacation")
    .reduce((s, a) => s + (Array.isArray(a.days) ? a.days.length : 0), 0);
}

interface ModalState {
  open: boolean;
  employee: Partial<Employee> | null;
  isNew: boolean;
}

export default function TeamView({
  department, employees, departments, showToast,
  weekMonday, weekOverrides, effectiveOverrides, onOverridesChange,
  standingOverrides, onStandingChange,
}: Props) {
  const weekDocId = `${department.id}_${weekIsoId(weekMonday)}`;
  const weekNum = fiscalWeekNumber(weekMonday);

  async function saveOverride(empId: string, ov: WeekOverride | null) {
    const next = { ...weekOverrides };
    if (ov && Object.keys(ov).length > 0) next[empId] = ov;
    else delete next[empId];
    onOverridesChange(next);
    await setDoc(doc(db, "weekOverrides", weekDocId), next);
  }

  async function saveStanding(next: Record<string, StandingEntry[]>) {
    onStandingChange(next);
    await setDoc(doc(db, "standingOverrides", department.id), next);
  }
  async function savePermanent(empId: string, ov: WeekOverride) {
    const clean: StandingEntry = { from: weekMonday };
    if (ov.weekly_hours !== undefined) clean.weekly_hours = ov.weekly_hours;
    if (ov.active !== undefined) clean.active = ov.active;
    if (ov.availability !== undefined) clean.availability = ov.availability;
    const arr = (standingOverrides[empId] ?? []).filter(e => e.from !== weekMonday);
    arr.push(clean);
    await saveStanding({ ...standingOverrides, [empId]: arr });
    // Las ausencias (y fixed) siguen siendo puntuales; los sticky ya van en standing.
    const { weekly_hours: _w, active: _a, availability: _av, ...rest } = ov;
    await saveOverride(empId, Object.keys(rest).length ? rest : null);
  }
  async function revertPermanent(empId: string) {
    const arr = (standingOverrides[empId] ?? []).filter(e => e.from !== weekMonday);
    arr.push({ from: weekMonday }); // "vuelta al base" desde esta semana (no toca semanas previas)
    await saveStanding({ ...standingOverrides, [empId]: arr });
  }
  function resolveStandingHere(empId: string): { fields: WeekOverride; fromWeek: number } | null {
    let best: StandingEntry | null = null;
    for (const e of (standingOverrides[empId] ?? [])) if (e.from <= weekMonday && (!best || e.from > best.from)) best = e;
    if (!best) return null;
    const { from, ...fields } = best;
    return Object.keys(fields).length ? { fields: fields as WeekOverride, fromWeek: fiscalWeekNumber(from) } : null;
  }
  const [search, setSearch] = useState("");
  const [hideInactive, setHideInactive] = useState(false);
  const [modal, setModal] = useState<ModalState>({
    open: false,
    employee: null,
    isNew: false,
  });

  const filtered = useMemo(() => {
    let list = employees;
    if (hideInactive) list = list.filter((e) => effectiveOverrides[e.id]?.active !== false);
    if (search) {
      const q = search.toLowerCase();
      list = list.filter((e) => e.name.toLowerCase().includes(q) || e.dni.toLowerCase().includes(q));
    }
    return list;
  }, [employees, search, hideInactive, effectiveOverrides]);

  function openNew() {
    setModal({
      open: true,
      isNew: true,
      employee: {
        name: "",
        dni: "",
        department: department.id,
        weekly_hours: 25,
        availability: "F",
        fixed: null,
        absences: [],
      },
    });
  }

  function openEdit(emp: Employee) {
    setModal({ open: true, isNew: false, employee: { ...emp } });
  }

  async function handleSave() {
    const e = modal.employee;
    if (!e || !e.name || !e.dni) return;
    const docId = e.dni!;
    let hoursToWrite = e.weekly_hours ?? 25;
    // Proteger el contrato base GLOBAL: si en un empleado existente cambia weekly_hours,
    // pedir confirmación (afecta a TODAS las semanas). El cambio puntual va por "Solo esta semana".
    if (!modal.isNew) {
      const orig = employees.find((x) => x.dni === e.dni);
      if (orig && hoursToWrite !== orig.weekly_hours) {
        const ok = confirm(
          `Vas a cambiar el contrato base de ${e.name} a ${hoursToWrite}h. ` +
          `Afecta a TODAS las semanas, incluidas las ya hechas.\n\n` +
          `Para un cambio de una sola semana usa "Solo esta semana (S${weekNum})".\n\n¿Continuar?`
        );
        if (!ok) hoursToWrite = orig.weekly_hours; // no se toca la base; el resto sí se guarda
      }
    }
    await setDoc(doc(db, "employees", docId), {
      name: e.name,
      dni: e.dni,
      department: e.department ?? department.id,
      weekly_hours: hoursToWrite,
      availability: e.availability ?? "F",
      fixed: e.fixed ?? null,
      absences: [], // las ausencias son por semana (weekOverrides), no en el doc global
    });
    setModal({ open: false, employee: null, isNew: false });
    showToast(modal.isNew ? "Persona añadida" : "Persona actualizada");
  }

  async function handleDelete() {
    const e = modal.employee;
    if (!e?.dni) return;
    if (!confirm(`¿Eliminar a ${e.name}?`)) return;
    await deleteDoc(doc(db, "employees", e.dni));
    setModal({ open: false, employee: null, isNew: false });
    showToast("Persona eliminada");
  }

  return (
    <>
      <div className="teamtools">
        <div className="search">
          <svg
            className="ico"
            viewBox="0 0 24 24"
            style={{ width: 16, height: 16, stroke: "var(--ink-3)" }}
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4-4" />
          </svg>
          <input
            placeholder="Buscar persona..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <button className={`btn btn-ghost ${hideInactive ? "active" : ""}`} onClick={() => setHideInactive(v => !v)} title="Mostrar solo las personas activas esta semana">
          {hideInactive ? "Ver todos" : "Solo activos"}
        </button>
        <div className="spacer" />
        <button className="btn btn-go" onClick={openNew}>
          <svg className="ico" viewBox="0 0 24 24">
            <path d="M12 5v14M5 12h14" />
          </svg>{" "}
          Añadir persona
        </button>
      </div>

      <div className="card">
        <div style={{ overflowX: "auto" }}>
          <table className="tbl">
            <thead>
              <tr>
                <th>Persona</th>
                <th>Departamento</th>
                <th>Contrato</th>
                <th>Disponibilidad</th>
                <th>Horario fijo</th>
                <th>Vacaciones</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((emp) => {
                const eff = effectiveOverrides[emp.id];
                const hpd = contractDist(eff?.weekly_hours ?? emp.weekly_hours, department.params).hpd;
                const vac = vacDaysCount(weekOverrides[emp.id]?.absences ?? []);
                const ov = weekOverrides[emp.id];
                const hasOv = !!ov;
                const isInactive = eff?.active === false;
                return (
                  <tr key={emp.id} style={isInactive ? { opacity: 0.4 } : {}}>
                    <td>
                      <div className="te-name">
                        <div
                          className="avmini"
                          style={{ background: department.color }}
                        >
                          {initials(emp.name)}
                        </div>
                        <div>
                          <b>{emp.name}</b>
                          <br />
                          <span>{emp.dni}</span>
                        </div>
                      </div>
                    </td>
                    <td>{department.name}</td>
                    <td className="basecell">
                      <b>{eff?.weekly_hours ?? emp.weekly_hours} h</b>
                      <small>{hpd}h/día</small>
                    </td>
                    <td>
                      {(() => {
                        const av = emp.availability;
                        const isWin = typeof av === "object" && av !== null && "from" in av;
                        const label = typeof av === "string"
                          ? (AVAIL_OPTIONS.find((a) => a.value === av)?.label ?? av)
                          : isWin ? "Pers." : "Por día";
                        return <span className={`pill p-${typeof av === "string" ? av : "F"}`}>{label}</span>;
                      })()}
                    </td>
                    <td>
                      <div className={`tg ${emp.fixed ? "on" : ""}`} />
                    </td>
                    <td>
                      <span className={`vacbadge ${vac ? "" : "none"}`}>
                        {vac ? `${vac} días` : "—"}
                      </span>
                    </td>
                    <td style={{ display: "flex", gap: 4, alignItems: "center" }}>
                      {hasOv && <span style={{ width: 7, height: 7, borderRadius: 4, background: "#d4940a", flexShrink: 0 }} title={`Override S${weekNum}`} />}
                      {hasOv && <button onClick={() => saveOverride(emp.id, null)} style={{ border: "none", background: "none", cursor: "pointer", fontSize: 10, color: "var(--ink-3)" }} title="Volver al base">↺</button>}
                      <button className="editbtn" onClick={() => openEdit(emp)}>
                        <svg className="ico" viewBox="0 0 24 24" style={{ width: 15, height: 15 }}><path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3Z" /></svg>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div style={{ padding: "0 18px 16px" }}>
          <button className="addrow" onClick={openNew}>
            <svg
              className="ico"
              viewBox="0 0 24 24"
              style={{ width: 15, height: 15 }}
            >
              <path d="M12 5v14M5 12h14" />
            </svg>{" "}
            Añadir persona al equipo de {department.name}
          </button>
        </div>
      </div>

      {/* MODAL */}
      {modal.open && modal.employee && (
        <EmployeeModal
          employee={modal.employee}
          isNew={modal.isNew}
          departments={departments}
          deptParams={department.params}
          onChange={(e) => setModal((m) => ({ ...m, employee: e }))}
          onSave={handleSave}
          onDelete={handleDelete}
          onClose={() => setModal({ open: false, employee: null, isNew: false })}
          weekNum={weekNum}
          weekOverride={modal.employee?.id ? weekOverrides[modal.employee.id] : undefined}
          onSaveOverride={(ov) => { if (modal.employee?.id) saveOverride(modal.employee.id, ov); }}
          onSavePermanent={(ov) => { if (modal.employee?.id) savePermanent(modal.employee.id, ov); }}
          onRevertPermanent={() => { if (modal.employee?.id) revertPermanent(modal.employee.id); }}
          standingHere={modal.employee?.id ? resolveStandingHere(modal.employee.id) : null}
        />
      )}
    </>
  );
}

/* ---------- Employee Modal ---------- */

function EmployeeModal({
  employee, isNew, departments, deptParams, onChange, onSave, onDelete, onClose,
  weekNum, weekOverride, onSaveOverride, onSavePermanent, onRevertPermanent, standingHere,
}: {
  employee: Partial<Employee>; isNew: boolean; departments: Department[];
  deptParams: Department["params"]; onChange: (e: Partial<Employee>) => void;
  onSave: () => void; onDelete: () => void; onClose: () => void;
  weekNum: number; weekOverride?: WeekOverride; onSaveOverride: (ov: WeekOverride | null) => void;
  onSavePermanent: (ov: WeekOverride) => void;
  onRevertPermanent: () => void;
  standingHere?: { fields: WeekOverride; fromWeek: number } | null;
}) {
  const [ov, setOv] = useState<WeekOverride>(weekOverride ?? {});
  const [persist, setPersist] = useState(false);
  const [absenceType, setAbsenceType] = useState("VCN");
  const hasFixed = !!employee.fixed;

  // Límites de la franja: desde el montaje (apertura − preopen, redondeado a la hora) hasta el cierre de tienda.
  // P.ej. tienda 08:00–21:00 con montaje 30' → franja 07:00–21:00. Fallback 07:00–22:00.
  const storeWindow = useMemo(() => {
    const p = departments.find((d) => d.id === employee.department)?.params ?? deptParams;
    const sh = p?.store_hours ?? {};
    const opens: number[] = []; const closes: number[] = [];
    for (const v of Object.values(sh)) {
      if (v?.open) opens.push(tmin(v.open));
      if (v?.close) closes.push(tmin(v.close));
    }
    if (!opens.length || !closes.length) return { openMin: 7 * 60, closeMin: 22 * 60 };
    const preMin = p?.preopen?.minutes ?? 30;
    return {
      openMin: Math.floor((Math.min(...opens) - preMin) / 60) * 60,
      closeMin: Math.max(...closes),
    };
  }, [departments, employee.department, deptParams]);
  // Las ausencias son POR SEMANA: viven en el override (estado ov), no en el doc global del empleado.
  const absences = ov.absences ?? [];

  // Build a map: day -> absence code
  const dayAbsenceMap: Record<string, string> = {};
  for (const a of absences) {
    if (Array.isArray(a.days)) {
      for (const d of a.days) dayAbsenceMap[d] = a.type;
    }
  }

  function toggleFixed() {
    if (hasFixed) {
      onChange({ ...employee, fixed: null });
    } else {
      onChange({
        ...employee,
        fixed: {
          MON: "10:00",
          TUE: "10:00",
          WED: "10:00",
          THU: "10:00",
          FRI: "10:00",
          SAT: "off",
          SUN: "off",
        },
      });
    }
  }

  function setFixedDay(day: string, val: string) {
    onChange({
      ...employee,
      fixed: { ...(employee.fixed ?? {}), [day]: val },
    });
  }

  function toggleAbsenceDay(day: string) {
    const current = dayAbsenceMap[day];
    const newMap = { ...dayAbsenceMap };
    if (current) {
      delete newMap[day]; // remove absence for this day
    } else {
      newMap[day] = absenceType; // add with selected type
    }
    // Rebuild absences array grouped by type
    const grouped: Record<string, string[]> = {};
    for (const [d, code] of Object.entries(newMap)) {
      if (!grouped[code]) grouped[code] = [];
      grouped[code].push(d);
    }
    const newAbsences: Absence[] = Object.entries(grouped).map(([type, days]) => ({ type, days }));
    // Actualiza y PERSISTE el override de la semana al instante (no en el doc global).
    const next: WeekOverride = { ...ov };
    if (newAbsences.length > 0) next.absences = newAbsences; else delete next.absences;
    (Object.keys(next) as (keyof WeekOverride)[]).forEach((k) => { if (next[k] === undefined) delete next[k]; });
    setOv(next);
    onSaveOverride(Object.keys(next).length > 0 ? next : null);
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{isNew ? "Añadir persona" : "Editar persona"}</h3>
          <button
            className="editbtn"
            onClick={onClose}
            style={{ background: "transparent" }}
          >
            ✕
          </button>
        </div>
        <div className="modal-body">
          <div className="form-field">
            <label>Nombre</label>
            <input
              className="form-input"
              value={employee.name ?? ""}
              onChange={(e) =>
                onChange({ ...employee, name: e.target.value })
              }
              placeholder="Apellido, Nombre"
            />
          </div>
          <div className="form-field">
            <label>DNI / NIE</label>
            <input
              className="form-input"
              value={employee.dni ?? ""}
              onChange={(e) =>
                onChange({ ...employee, dni: e.target.value })
              }
              disabled={!isNew}
            />
          </div>
          <div style={{ display: "flex", gap: 14 }}>
            <div className="form-field" style={{ flex: 1 }}>
              <label>Departamento</label>
              <select
                className="sel"
                style={{ width: "100%" }}
                value={employee.department ?? ""}
                onChange={(e) =>
                  onChange({ ...employee, department: e.target.value })
                }
              >
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field" style={{ flex: 1 }}>
              <label>Contrato base (fijo · afecta a TODAS las semanas)</label>
              <select
                className="sel"
                style={{ width: "100%" }}
                value={employee.weekly_hours ?? 25}
                onChange={(e) =>
                  onChange({
                    ...employee,
                    weekly_hours: Number(e.target.value),
                  })
                }
              >
                {HOURS_OPTIONS.map((h) => (
                  <option key={h} value={h}>
                    {h} h ({contractDist(h, deptParams).hpd}h/día)
                  </option>
                ))}
              </select>
            </div>
          </div>
          <AvailabilityEditor availability={employee.availability ?? "F"}
            onChange={(av) => onChange({ ...employee, availability: av })}
            openMin={storeWindow.openMin} closeMin={storeWindow.closeMin} />
          <div className="form-field">
            <label style={{ display: "flex", alignItems: "center", gap: 10 }}>
              Horario fijo
              <div
                className={`tg ${hasFixed ? "on" : ""}`}
                onClick={toggleFixed}
              />
            </label>
            {hasFixed && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(7,1fr)",
                  gap: 6,
                  marginTop: 8,
                }}
              >
                {DAYS_KEYS.map((d) => (
                  <div key={d} style={{ textAlign: "center" }}>
                    <div
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        color: "var(--ink-3)",
                        marginBottom: 4,
                      }}
                    >
                      {DAY_SHORT[d]}
                    </div>
                    <input
                      className="timeinput"
                      style={{ width: "100%" }}
                      value={employee.fixed?.[d] ?? "off"}
                      onChange={(e) => setFixedDay(d, e.target.value)}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="form-field">
            <label>Ausencias (días libres esta semana)</label>
            <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
              {DEFAULT_ABSENCE_TYPES.map((at) => (
                <button key={at.code} onClick={() => setAbsenceType(at.code)} style={{
                  padding: "4px 10px", borderRadius: 8, fontSize: 11, fontWeight: 600,
                  border: absenceType === at.code ? "2px solid var(--garnet)" : "1px solid var(--line)",
                  background: absenceType === at.code ? "var(--garnet)" : "var(--canvas)",
                  color: absenceType === at.code ? "#fff" : "var(--ink-2)",
                  cursor: "pointer",
                }}>{at.code}</button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--ink-3)", marginBottom: 6 }}>
              Selecciona tipo y pulsa los días:
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              {DAYS_KEYS.map((d) => {
                const code = dayAbsenceMap[d];
                return (
                  <button key={d} style={{
                    padding: "6px 10px", borderRadius: 8, fontSize: 12, fontWeight: 600,
                    background: code ? "var(--gold)" : "var(--canvas)",
                    color: code ? "#7a5500" : "var(--ink-2)",
                    border: "1px solid var(--line)", cursor: "pointer",
                    display: "flex", flexDirection: "column", alignItems: "center", gap: 2,
                  }} onClick={() => toggleAbsenceDay(d)}>
                    {DAY_SHORT[d]}
                    {code && <span style={{ fontSize: 8, fontWeight: 700 }}>{code}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        {/* WEEK OVERRIDE section */}
        {!isNew && (
          <div style={{ padding: "0 22px 14px", borderTop: "1px solid var(--line)", marginTop: 4, paddingTop: 14 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink)", marginBottom: 8, display: "flex", alignItems: "center", gap: 8 }}>
              Esta semana · Semana {weekNum}
              {Object.keys(ov).length > 0 && <span style={{ width: 7, height: 7, borderRadius: 4, background: "#d4940a" }} />}
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 12 }}>
              <div className="form-field" style={{ flex: 1, minWidth: 160, marginBottom: 8 }}>
                <label>Solo esta semana (S{weekNum})</label>
                <input className="form-input" type="number" placeholder={String(employee.weekly_hours ?? 25)}
                  value={ov.weekly_hours ?? ""} onChange={e => setOv({ ...ov, weekly_hours: e.target.value ? +e.target.value : undefined })} />
                <span style={{ fontSize: 10, color: "var(--ink-3)", marginTop: 2, display: "block" }}>{persist ? "Se mantiene desde esta semana en adelante" : "Cambio puntual; no afecta a otras semanas"}</span>
              </div>
              <div className="form-field" style={{ flex: 1, minWidth: 120, marginBottom: 8 }}>
                <label>Disponibilidad</label>
                <select className="sel" style={{ width: "100%" }} value={ov.availability ?? ""}
                  onChange={e => setOv({ ...ov, availability: (e.target.value || undefined) as WeekOverride["availability"] })}>
                  <option value="">= Base ({typeof employee.availability === "string" ? employee.availability : "por día"})</option>
                  <option value="M">Mañana</option><option value="T">Tarde</option><option value="F">Completa</option>
                </select>
              </div>
              <div className="form-field" style={{ flex: 1, minWidth: 120, marginBottom: 8 }}>
                <label>Activo esta semana</label>
                <div className={`tg ${ov.active !== false ? "on" : ""}`} onClick={() => setOv({ ...ov, active: ov.active === false ? undefined : false })} />
              </div>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginBottom: 8, cursor: "pointer" }}>
              <input type="checkbox" checked={persist} onChange={e => setPersist(e.target.checked)} />
              Mantener en las semanas siguientes
            </label>
            {standingHere && (
              <div style={{ fontSize: 11, color: "#8a6d00", background: "#fdf6e3", border: "1px solid #f0e0b0", borderRadius: 6, padding: "4px 8px", marginBottom: 8 }}>
                Permanente activo: {[
                  standingHere.fields.weekly_hours !== undefined ? `${standingHere.fields.weekly_hours}h` : null,
                  standingHere.fields.active === false ? "inactivo" : null,
                  standingHere.fields.availability ? standingHere.fields.availability : null,
                ].filter(Boolean).join(" · ")} · desde S{standingHere.fromWeek}
              </div>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={() => {
                if (persist) onSavePermanent(ov);
                else onSaveOverride(Object.keys(ov).length > 0 ? ov : null);
              }}>
                {persist ? `Guardar permanente (desde S${weekNum})` : `Guardar override S${weekNum}`}
              </button>
              {Object.keys(ov).length > 0 && (
                <button style={{ border: "none", background: "none", cursor: "pointer", fontSize: 11, color: "var(--ink-3)" }}
                  onClick={() => { setOv({}); onSaveOverride(null); }}>↺ Volver al base</button>
              )}
              {standingHere && (
                <button style={{ border: "none", background: "none", cursor: "pointer", fontSize: 11, color: "var(--ink-3)" }}
                  onClick={() => onRevertPermanent()}>↺ Quitar permanente (desde S{weekNum})</button>
              )}
            </div>
          </div>
        )}

        <div className="modal-foot">
          {!isNew && (
            <button className="btn-danger" onClick={onDelete}>
              Eliminar
            </button>
          )}
          <div className="spacer" />
          <button className="btn btn-ghost" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-go" onClick={onSave}>
            {isNew ? "Añadir" : "Guardar base"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------- Availability Editor (simple + per-day) ---------- */
const AV_OPTS = [
  { v: "M", l: "Mañana", c: "#fde6c7" },
  { v: "T", l: "Tarde", c: "#dbe7fb" },
  { v: "F", l: "Completa", c: "#d8f1e7" },
  { v: "X", l: "—", c: "#f0f0f0" },
] as const;
const DAY_KEYS_LO = ["mon","tue","wed","thu","fri","sat","sun"] as const;
const DAY_LABELS_SHORT = ["L","M","X","J","V","S","D"];

function AvailabilityEditor({ availability, onChange, openMin, closeMin }: {
  availability: Employee["availability"];
  onChange: (av: Employee["availability"]) => void;
  openMin: number; closeMin: number;
}) {
  const isWindow = typeof availability === "object" && availability !== null && "from" in availability;
  const isPerDay = typeof availability === "object" && availability !== null && !isWindow;
  const simpleVal = isWindow ? "W" : isPerDay ? "F" : (availability as string);
  const [expanded, setExpanded] = useState(isPerDay);

  const perDay: Record<string, string> = isPerDay
    ? (availability as Record<string, string>)
    : Object.fromEntries(DAY_KEYS_LO.map(d => [d, isWindow ? "F" : simpleVal]));

  function setSimple(v: string) {
    if (v === "W") {
      // Ventana por defecto = desde el montaje hasta el cierre real del día (incl. partidos).
      // El usuario la ajusta con la franja; "Cierre" = extremo abierto que sigue el cierre del día.
      onChange({ from: mhm(openMin), to: "Cierre" });
      setExpanded(false);
      return;
    }
    onChange(v as Employee["availability"]);
    setExpanded(false);
  }

  function setDay(day: string, v: string) {
    const next = { ...perDay, [day]: v };
    // If all the same, collapse to simple
    const vals = new Set(Object.values(next));
    if (vals.size === 1 && !vals.has("X")) {
      onChange([...vals][0] as Employee["availability"]);
    } else {
      onChange(next as unknown as Employee["availability"]);
    }
  }

  // ── Franja personalizada (solo en modo ventana) ──
  const win = isWindow ? (availability as { from: string; to: string }) : null;
  const span = Math.max(30, closeMin - openMin);
  const fromMin = win ? Math.min(Math.max(tmin(win.from), openMin), closeMin) : openMin;
  // "Cierre" (extremo abierto) se dibuja en el tope derecho de la pista.
  const toMin = win ? (win.to === "Cierre" ? closeMin : Math.min(Math.max(tmin(win.to), openMin), closeMin)) : closeMin;
  const pct = (m: number) => ((m - openMin) / span) * 100;
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<"from" | "to" | null>(null);

  function snapFromX(clientX: number): number {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r) return openMin;
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    return Math.round((openMin + ratio * span) / 30) * 30;
  }
  function onHandleDown(which: "from" | "to", e: React.PointerEvent) {
    e.preventDefault(); dragRef.current = which;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }
  function onTrackMove(e: React.PointerEvent) {
    if (!dragRef.current || !win) return;
    const m = snapFromX(e.clientX);
    if (dragRef.current === "from") {
      const nf = Math.max(openMin, Math.min(m, toMin - 30));
      onChange({ from: mhm(nf), to: win.to });
    } else {
      const nt = Math.min(closeMin, Math.max(m, fromMin + 30));
      // En el tope derecho → "Cierre" (sigue el cierre del día); si no, hora concreta (tope duro).
      onChange({ from: win.from, to: nt >= closeMin ? "Cierre" : mhm(nt) });
    }
  }
  function onTrackUp() { dragRef.current = null; }

  const hourMarks: number[] = [];
  for (let m = Math.ceil(openMin / 60) * 60; m <= closeMin; m += 60) hourMarks.push(m);

  return (
    <div className="form-field">
      <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
        Disponibilidad
        {isPerDay && <span style={{ width: 6, height: 6, borderRadius: 3, background: "#d4940a" }} title="Modo por día" />}
        {isWindow && <span style={{ width: 6, height: 6, borderRadius: 3, background: "var(--garnet)" }} title="Ventana personalizada" />}
      </label>
      {!expanded && (
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select className="sel" style={{ width: "100%" }} value={simpleVal}
            onChange={e => setSimple(e.target.value)}>
            <option value="M">Mañana</option>
            <option value="T">Tarde</option>
            <option value="F">Completa</option>
            <option value="W">Personalizada</option>
          </select>
        </div>
      )}

      {/* FRANJA — solo en modo Personalizada */}
      {isWindow && win && (
        <div style={{ marginTop: 14, marginBottom: 4, userSelect: "none" }}>
          <div ref={trackRef} onPointerMove={onTrackMove} onPointerUp={onTrackUp}
            style={{ position: "relative", height: 8, background: "var(--line)", borderRadius: 5, margin: "26px 12px 0" }}>
            {/* ventana resaltada */}
            <div style={{ position: "absolute", top: 0, bottom: 0, left: `${pct(fromMin)}%`, width: `${pct(toMin) - pct(fromMin)}%`, background: "var(--garnet)", borderRadius: 5 }} />
            {/* tiradores */}
            {([["from", fromMin, win.from], ["to", toMin, win.to]] as const).map(([which, m, lbl]) => (
              <div key={which} onPointerDown={e => onHandleDown(which, e)}
                style={{ position: "absolute", top: "50%", left: `${pct(m)}%`, transform: "translate(-50%,-50%)",
                  width: 20, height: 20, borderRadius: "50%", background: "#fff", border: "2px solid var(--garnet)",
                  boxShadow: "0 1px 4px rgba(0,0,0,.2)", cursor: "grab", touchAction: "none", zIndex: 2 }}>
                <span style={{ position: "absolute", bottom: 24, left: "50%", transform: "translateX(-50%)",
                  fontSize: 11, fontWeight: 700, color: "var(--garnet)", fontFamily: "'Spline Sans Mono'", whiteSpace: "nowrap" }}>{lbl}</span>
              </div>
            ))}
          </div>
          {/* marcas de hora */}
          <div style={{ position: "relative", height: 16, margin: "4px 12px 0" }}>
            {hourMarks.map(m => (
              <div key={m} style={{ position: "absolute", left: `${pct(m)}%`, transform: "translateX(-50%)", textAlign: "center" }}>
                <div style={{ width: 1, height: 4, background: "var(--line)", margin: "0 auto" }} />
                <span style={{ fontSize: 9, color: "var(--ink-3)" }}>{m / 60}</span>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 11, color: "var(--ink-2)", fontWeight: 600, marginTop: 4 }}>
            Puede trabajar de {win.from} a {win.to === "Cierre" ? "el cierre" : win.to}
          </div>
        </div>
      )}

      {/* Enlace "por día": oculto en modo Personalizada (ventana y por-día son excluyentes) */}
      {!isWindow && (
        <button onClick={() => setExpanded(!expanded)} style={{
          border: "none", background: "none", cursor: "pointer", fontSize: 11,
          color: "var(--blau-bright)", fontWeight: 500, padding: "4px 0", marginTop: 2,
        }}>{expanded ? "▾ Simplificar" : "▸ Disponibilidad por día"}</button>
      )}
      {expanded && !isWindow && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4, marginTop: 4 }}>
          {DAY_KEYS_LO.map((dk, i) => {
            const val = perDay[dk] ?? "F";
            const opt = AV_OPTS.find(a => a.v === val);
            return (
              <div key={dk} style={{ textAlign: "center" }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: "var(--ink-3)", marginBottom: 3 }}>{DAY_LABELS_SHORT[i]}</div>
                <select className="sel" style={{ width: "100%", fontSize: 11, padding: "3px 4px", background: opt?.c ?? "#fff" }}
                  value={val} onChange={e => setDay(dk, e.target.value)}>
                  {AV_OPTS.map(a => <option key={a.v} value={a.v}>{a.v === "X" ? "—" : a.v}</option>)}
                </select>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
