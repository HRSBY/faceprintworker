const TIMEZONE = "Asia/Kuala_Lumpur";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8"
  };
}

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: corsHeaders() });
}

function getKLDateParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  return {
    monthTab: `${parts.year}-${parts.month}`,
    dateStr: `${parts.day}/${parts.month}/${parts.year}`,
    timeStr: `${parts.hour}:${parts.minute}:${parts.second}`
  };
}

async function authAdmin(db, loginId, password) {
  const id = String(loginId || "").trim().toUpperCase();
  const pass = String(password || "").trim();
  if (!id || !pass) return null;
  return await db
    .prepare("SELECT login_id, role, group_access, name_admin FROM admins WHERE UPPER(login_id) = ? AND password = ?")
    .bind(id, pass)
    .first();
}

async function reverseGeocode(lat, lng) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (Number.isNaN(nLat) || Number.isNaN(nLng)) return "Lokasi tidak tersedia";
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${nLat}&lon=${nLng}&zoom=18&addressdetails=1`;
    const r = await fetch(url, { headers: { "User-Agent": "FacePrintAttendance/1.0" } });
    if (r.ok) {
      const data = await r.json();
      if (data && data.display_name) return data.display_name;
    }
  } catch (_) {}
  return `${nLat.toFixed(5)}, ${nLng.toFixed(5)}`;
}

async function syncToGoogleSheet(env) {
  if (!env.GAS_SYNC_URL || !env.SYNC_SECRET) {
    return { success: false, message: "Belum set GAS_SYNC_URL atau SYNC_SECRET" };
  }
  const { results: pendingLogs } = await env.DB
    .prepare("SELECT * FROM attendance_logs WHERE synced_to_sheet = 0 ORDER BY id ASC LIMIT 200")
    .all();
  const { results: employees } = await env.DB
    .prepare("SELECT staff_code, name, passport_no, group_name, status, face_descriptor, registered_by FROM employees")
    .all();

  if (!pendingLogs.length && !employees.length) {
    return { success: true, syncedCount: 0 };
  }

  const resp = await fetch(env.GAS_SYNC_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      secret: env.SYNC_SECRET,
      logs: pendingLogs,
      employees: employees
    })
  });

  const rawText = await resp.text();
  if (!resp.ok) {
    return { success: false, message: `GAS HTTP ${resp.status}: ${rawText.slice(0, 120)}` };
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch (_) {
    return { success: false, message: `GAS mengembalikan format bukan JSON: ${rawText.slice(0, 120)}` };
  }

  if (data.success && Array.isArray(data.syncedIds) && data.syncedIds.length > 0) {
    const placeholders = data.syncedIds.map(() => "?").join(",");
    await env.DB
      .prepare(`UPDATE attendance_logs SET synced_to_sheet = 1 WHERE id IN (${placeholders})`)
      .bind(...data.syncedIds)
      .run();
  }
  return {
    success: Boolean(data.success),
    syncedCount: (data.syncedIds || []).length,
    message: data.message || ""
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (!env.DB) {
    return jsonRes({ success: false, message: "D1 binding DB belum dikonfigurasi." }, 500);
  }

  const url = new URL(request.url);
  const params = url.searchParams;

  try {
    if (request.method === "GET") {
      const action = (params.get("action") || "").trim();

      if (action === "getEmployees") {
        const res = await env.DB
          .prepare("SELECT staff_code, name, passport_no, face_descriptor FROM employees WHERE LOWER(status) = 'active' AND face_descriptor != ''")
          .all();
        const employees = [];
        for (const r of (res.results || [])) {
          try {
            const arr = JSON.parse(r.face_descriptor);
            if (Array.isArray(arr) && arr.length >= 64) {
              employees.push({
                staffCode: r.staff_code,
                name: r.name,
                passport: r.passport_no || "",
                descriptor: arr
              });
            }
          } catch (_) {}
        }
        return jsonRes({ success: true, employees });
      }

      if (action === "getAdminEmployees") {
        const admin = await authAdmin(env.DB, params.get("loginId"), params.get("password"));
        if (!admin) return jsonRes({ success: false, message: "Login ID atau Kata Laluan tidak sah!" });

        const res = (admin.group_access === "ALL")
          ? await env.DB.prepare("SELECT staff_code, name, passport_no, group_name, status, face_descriptor, registered_by FROM employees WHERE LOWER(status) = 'active' ORDER BY staff_code ASC").all()
          : await env.DB.prepare("SELECT staff_code, name, passport_no, group_name, status, face_descriptor, registered_by FROM employees WHERE LOWER(status) = 'active' AND LOWER(group_name) = LOWER(?) ORDER BY staff_code ASC").bind(admin.group_access).all();

        const employees = (res.results || []).map(r => ({
          staffCode: r.staff_code,
          name: r.name,
          passport: r.passport_no || "",
          group: r.group_name || "",
          status: r.status || "Active",
          hasFace: Boolean(r.face_descriptor && r.face_descriptor.trim()),
          registeredBy: r.registered_by || ""
        }));

        const monthsRes = await env.DB
          .prepare("SELECT DISTINCT month_tab FROM attendance_logs ORDER BY month_tab DESC")
          .all();
        const monthTabs = (monthsRes.results || []).map(m => m.month_tab).filter(Boolean);

        return jsonRes({
          success: true,
          admin: {
            loginId: admin.login_id,
            role: admin.role,
            groupAccess: admin.group_access,
            name: admin.name_admin
          },
          employees,
          monthTabs
        });
      }

      if (action === "queryMonthly") {
        const admin = await authAdmin(env.DB, params.get("loginId"), params.get("password"));
        if (!admin) return jsonRes({ success: false, message: "Login ID atau Kata Laluan tidak sah!" });

        const monthTab = (params.get("monthTab") || "").trim();
        const kw = (params.get("keyword") || "").trim().toLowerCase();
        if (!monthTab) return jsonRes({ success: false, message: "Sila pilih bulan." });

        const logsRes = await env.DB
          .prepare("SELECT * FROM attendance_logs WHERE month_tab = ? ORDER BY id ASC")
          .bind(monthTab)
          .all();
        const empRes = await env.DB
          .prepare("SELECT staff_code, name, passport_no, group_name FROM employees")
          .all();
        const empMap = {};
        for (const e of (empRes.results || [])) empMap[e.staff_code.toUpperCase()] = e;

        const grouped = {};
        for (const item of (logsRes.results || [])) {
          const code = String(item.staff_code || "").trim();
          const empMeta = empMap[code.toUpperCase()] || {};
          if (admin.group_access !== "ALL") {
            if (String(empMeta.group_name || "").toLowerCase() !== admin.group_access.toLowerCase()) continue;
          }
          const name = String(item.name || empMeta.name || "").trim();
          const passport = String(item.passport_no || empMeta.passport_no || "").trim();
          if (kw && !code.toLowerCase().includes(kw) && !name.toLowerCase().includes(kw) && !passport.toLowerCase().includes(kw)) {
            continue;
          }
          if (!grouped[code]) grouped[code] = { staffCode: code, name, passport, daysMap: {} };
          const dKey = item.date_str;
          if (!grouped[code].daysMap[dKey]) {
            grouped[code].daysMap[dKey] = { date: dKey, inTime: "—", outTime: "—", location: item.address || "—" };
          }
          if (String(item.clock_type).toUpperCase() === "MASUK") {
            grouped[code].daysMap[dKey].inTime = item.time_str;
          } else {
            grouped[code].daysMap[dKey].outTime = item.time_str;
          }
          if (item.address) grouped[code].daysMap[dKey].location = item.address;
        }

        const records = Object.values(grouped).map(g => ({
          staffCode: g.staffCode,
          name: g.name,
          passport: g.passport,
          days: Object.values(g.daysMap)
        }));

        return jsonRes({ success: true, month: monthTab, records });
      }

      if (action === "syncNow") {
        return jsonRes(await syncToGoogleSheet(env));
      }

      return jsonRes({ success: true, message: "API Ready" });
    }

    if (request.method === "POST") {
      const body = await request.json();
      const action = String(body.action || "clock").trim();

      if (action === "addEmployee") {
        const admin = await authAdmin(env.DB, body.loginId, body.password);
        if (!admin) return jsonRes({ success: false, message: "Akses admin tidak sah." });

        const code = String(body.staffCode || "").trim().toUpperCase();
        const name = String(body.name || "").trim().toUpperCase();
        const passport = String(body.passport || "").trim().toUpperCase();
        const group = String(body.group || (admin.group_access !== "ALL" ? admin.group_access : "Group A")).trim();
        const status = String(body.status || "Active").trim() || "Active";
        if (!code || !name) return jsonRes({ success: false, message: "Sila isi Staff Code dan Nama Pekerja." });

        const existed = await env.DB.prepare("SELECT staff_code FROM employees WHERE UPPER(staff_code) = ?").bind(code).first();
        if (existed) return jsonRes({ success: false, message: `Staff Code ${code} sudah wujud.` });

        await env.DB
          .prepare("INSERT INTO employees (staff_code, name, passport_no, group_name, status, registered_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))")
          .bind(code, name, passport, group, status, `Ditambah oleh ${admin.login_id}`)
          .run();

        return jsonRes({ success: true, staffCode: code, message: `Pekerja ${name} (${code}) berjaya ditambah!` });
      }

      if (action === "saveFace") {
        const admin = await authAdmin(env.DB, body.loginId, body.password);
        if (!admin) return jsonRes({ success: false, message: "Akses admin tidak sah." });

        const code = String(body.staffCode || "").trim().toUpperCase();
        const desc = body.descriptor;
        if (!code || !Array.isArray(desc) || desc.length < 64) {
          return jsonRes({ success: false, message: "Data wajah atau Staff Code tidak lengkap." });
        }

        const emp = await env.DB.prepare("SELECT staff_code, name FROM employees WHERE UPPER(staff_code) = ?").bind(code).first();
        if (!emp) return jsonRes({ success: false, message: "Staff Code tidak dijumpai." });

        const { dateStr, timeStr } = getKLDateParts();
        const regText = `${admin.login_id} (${dateStr} ${timeStr.slice(0, 5)})`;
        await env.DB
          .prepare("UPDATE employees SET face_descriptor = ?, registered_by = ?, updated_at = datetime('now') WHERE UPPER(staff_code) = ?")
          .bind(JSON.stringify(desc), regText, code)
          .run();

        return jsonRes({ success: true, message: `Wajah ${emp.name} (${emp.staff_code}) berjaya disimpan!` });
      }

      const code = String(body.staffCode || "").trim().toUpperCase();
      const clockType = String(body.clockType || "MASUK").trim().toUpperCase();
      const emp = await env.DB
        .prepare("SELECT staff_code, name, passport_no FROM employees WHERE UPPER(staff_code) = ?")
        .bind(code)
        .first();
      if (!emp) return jsonRes({ success: false, message: "Maklumat pekerja tidak dijumpai." });

      const { monthTab, dateStr, timeStr } = getKLDateParts();
      const address = await reverseGeocode(body.lat, body.lng);

      await env.DB
        .prepare(`INSERT INTO attendance_logs
          (staff_code, name, passport_no, clock_type, date_str, time_str, month_tab, lat, lng, address, synced_to_sheet)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
        .bind(
          emp.staff_code,
          emp.name,
          emp.passport_no || "",
          clockType === "KELUAR" ? "KELUAR" : "MASUK",
          dateStr,
          timeStr,
          monthTab,
          String(body.lat ?? ""),
          String(body.lng ?? ""),
          address
        )
        .run();

      return jsonRes({
        success: true,
        name: emp.name,
        staffCode: emp.staff_code,
        clockType: clockType === "MASUK" ? "MASUK KERJA" : "KELUAR KERJA",
        date: dateStr,
        time: timeStr,
        address
      });
    }

    return jsonRes({ success: false, message: "Method not allowed" }, 405);
  } catch (err) {
    return jsonRes({ success: false, message: "Ralat pelayan: " + err.message }, 500);
  }
}
