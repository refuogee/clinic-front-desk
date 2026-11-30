// Seeds a local HAPI FHIR server with a fictional clinic:
// one Organization, two Practitioners, a Schedule each, 30-minute Slots
// for the next 14 days, three test Patients and one existing Appointment.
//
// Safe to re-run: every resource has a fixed id and is written with PUT,
// so running it twice updates rather than duplicates.
//
// Usage: npm run seed   (FHIR_BASE defaults to http://localhost:8080/fhir)

import { readFileSync } from "node:fs";

const FHIR_BASE = process.env.FHIR_BASE ?? "http://localhost:8080/fhir";
const DAYS_AHEAD = 14;
const SLOT_MINUTES = 30;
const TZ_OFFSET = "+02:00"; // South Africa, no daylight saving

type Resource = { resourceType: string; id: string; [key: string]: unknown };

const clinic = JSON.parse(
  readFileSync(new URL("../config/clinic.json", import.meta.url), "utf8"),
);

// ---------- helpers ----------

const pad = (n: number) => String(n).padStart(2, "0");

/** Local SA date-time string, e.g. 2026-12-01T09:30:00+02:00 */
function sast(y: number, m: number, d: number, h: number, min: number): string {
  return `${y}-${pad(m)}-${pad(d)}T${pad(h)}:${pad(min)}:00${TZ_OFFSET}`;
}

/** Today's date in Johannesburg as [year, month(1-12), day]. */
function todayInSA(): [number, number, number] {
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
  }).format(new Date()); // "2026-11-30"
  const [y, m, d] = iso.split("-").map(Number);
  return [y, m, d];
}

/** Opening hours per weekday (0 = Sunday). null = closed. */
function hoursFor(weekday: number): { open: number; close: number } | null {
  if (weekday === 0) return null; // Sunday
  if (weekday === 6) return { open: 8, close: 12.5 }; // Saturday
  return { open: 8, close: 16.5 }; // Mon-Fri
}

// ---------- resources ----------

const organization: Resource = {
  resourceType: "Organization",
  id: clinic.id,
  active: true,
  name: clinic.name,
  telecom: [{ system: "phone", value: clinic.phone }],
  address: [{ text: clinic.address }],
};

const practitioners: Resource[] = clinic.practitioners.map(
  (p: { id: string; name: string; role: string }) => {
    const parts = p.name.split(" ");
    return {
      resourceType: "Practitioner",
      id: p.id,
      active: true,
      name: [{ text: p.name, prefix: [parts[0]], family: parts[parts.length - 1] }],
      qualification: [{ code: { text: p.role } }],
    };
  },
);

const schedules: Resource[] = practitioners.map((p) => ({
  resourceType: "Schedule",
  id: `sched-${p.id}`,
  active: true,
   actor: [{ reference: `Practitioner/${p.id}` }],
  comment: `Bookable times for ${(p.name as { text: string }[])[0].text}`,
}));

function buildSlots(): Resource[] {
  const [y0, m0, d0] = todayInSA();
  const slots: Resource[] = [];

  // Start tomorrow so we never create slots in the past.
  for (let i = 1; i <= DAYS_AHEAD; i++) {
    const day = new Date(Date.UTC(y0, m0 - 1, d0 + i));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const hours = hoursFor(day.getUTCDay());
    if (!hours) continue;

    for (const sched of schedules) {
      for (let t = hours.open * 60; t + SLOT_MINUTES <= hours.close * 60; t += SLOT_MINUTES) {
        const sh = Math.floor(t / 60), sm = t % 60;
        const eh = Math.floor((t + SLOT_MINUTES) / 60), em = (t + SLOT_MINUTES) % 60;
        const who = sched.id.replace("sched-", "");
        slots.push({
          resourceType: "Slot",
          id: `slot-${who}-${y}${pad(m)}${pad(d)}-${pad(sh)}${pad(sm)}`,
          schedule: { reference: `Schedule/${sched.id}` },
          status: "free",
          start: sast(y, m, d, sh, sm),
          end: sast(y, m, d, eh, em),
        });
      }
    }
  }
  return slots;
}

const patients: Resource[] = [
  { id: "pt-thandi", given: "Thandi", family: "Mokoena", birthDate: "1994-03-12", phone: "+27820000001", gender: "female" },
  { id: "pt-sipho", given: "Sipho", family: "Dlamini", birthDate: "1981-07-28", phone: "+27820000002", gender: "male" },
  { id: "pt-ayesha", given: "Ayesha", family: "Patel", birthDate: "2001-11-05", phone: "+27820000003", gender: "female" },
].map((p) => ({
  resourceType: "Patient",
  id: p.id,
  active: true,
  name: [{ given: [p.given], family: p.family }],
  gender: p.gender,
  birthDate: p.birthDate,
  telecom: [{ system: "phone", value: p.phone, use: "mobile" }],
  managingOrganization: { reference: `Organization/${clinic.id}` },
}));

// ---------- one existing booking, so cancel/reschedule can be tested ----------

function existingBooking(slots: Resource[]): Resource[] {
  const slot = slots.find(
    (s) => (s.id as string).startsWith("slot-dr-mabaso-") && (s.id as string).endsWith("-0900"),
  );
  if (!slot) return [];
  slot.status = "busy";
  return [
    {
      resourceType: "Appointment",
      id: "appt-thandi-1",
      status: "booked",
      description: "GP consultation",
      slot: [{ reference: `Slot/${slot.id}` }],
      start: slot.start,
      end: slot.end,
      participant: [
        { actor: { reference: "Patient/pt-thandi" }, status: "accepted" },
        { actor: { reference: "Practitioner/dr-mabaso" }, status: "accepted" },
      ],
    },
  ];
}

// ---------- send ----------

async function sendTransaction(resources: Resource[]) {
  const bundle = {
    resourceType: "Bundle",
    type: "transaction",
    entry: resources.map((r) => ({
      resource: r,
      request: { method: "PUT", url: `${r.resourceType}/${r.id}` },
    })),
  };

  const res = await fetch(FHIR_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/fhir+json" },
    body: JSON.stringify(bundle),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`FHIR server returned ${res.status}:\n${text.slice(0, 2000)}`);
  }
}

async function main() {
  const slots = buildSlots();
  const appointments = existingBooking(slots);

  // Order matters inside a transaction only for readability; HAPI resolves references.
  const all = [organization, ...practitioners, ...schedules, ...patients, ...slots, ...appointments];

  console.log(`Seeding ${FHIR_BASE} ...`);
  await sendTransaction(all);

  console.log(`Done:
  1 organization   (${clinic.name})
  ${practitioners.length} practitioners
  ${schedules.length} schedules
  ${patients.length} patients
  ${slots.length} slots (next ${DAYS_AHEAD} days, ${SLOT_MINUTES} min each)
  ${appointments.length} existing appointment (Thandi with Dr Mabaso)`);
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
