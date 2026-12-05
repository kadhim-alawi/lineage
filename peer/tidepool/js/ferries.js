// Tidepool Ferries: timetable, fares, rules and bookings. Pure business code with no
// page access, so the page, the assistant's actions and the bridge all share one set of
// rules. Tidepool Ferries is a demo site made for Lineage; its routes are fictional.

/**
 * The published data: routes, sailing times, fares and rules.
 */
export class FerryData {
  static ROUTES = {
    "harbour-gull": { name: "Tidepool Harbour → Gull Island", minutes: 25, cars: false, times: ["07:30", "09:30", "12:00", "15:00", "18:30"], notSunday: ["07:30"] },
    "gull-harbour": { name: "Gull Island → Tidepool Harbour", minutes: 25, cars: false, times: ["08:15", "10:15", "13:00", "16:00", "19:15"], notSunday: ["08:15"] },
    "harbour-kelp": { name: "Tidepool Harbour → Kelp Point", minutes: 40, cars: true, times: ["08:00", "13:30", "17:45"], notSunday: ["08:00"] },
    "kelp-harbour": { name: "Kelp Point → Tidepool Harbour", minutes: 40, cars: true, times: ["09:00", "14:30", "18:45"], notSunday: ["09:00"] },
  };

  /** One-way adult fares in cents, by route. */
  static ADULT_CENTS = { "harbour-gull": 850, "gull-harbour": 850, "harbour-kelp": 1200, "kelp-harbour": 1200 };
  static BIKE_CENTS = 300;
  static CAR_CENTS = 3500;
  /** A return ticket costs this much times the one-way fare. */
  static RETURN_FACTOR = 1.8;
  static SEATS = 120;
  static CARS_PER_SAILING = 6;
  static BOOK_DAYS_AHEAD = 60;

  static RULES = [
    "Children aged 5 to 15 pay half the adult fare. Children under 5 travel free but still need a place.",
    "Bikes cost $3.00 each way and are not carried on the last sailing of the day in either direction.",
    "Cars are carried only between Tidepool Harbour and Kelp Point, at most 6 per sailing, $35.00 each way, driver's ticket extra.",
    "Dogs on a lead travel free.",
    "A return ticket costs 1.8 times the one-way fare, with the return on the reverse route on the same day.",
    "The first sailing of the day on each route does not run on Sundays.",
    "Bookings can be made from today up to 60 days ahead. Online bookings cannot be changed or refunded; call the office.",
  ];

  static NOT_OFFERED = [
    "refunds or changes to bookings online (call the office)",
    "season passes",
    "taxis, bike hire or car hire",
    "parking reservations",
    "weather guarantees or forecasts",
  ];

  static CONTACT = { phone: "+1 555 0142", hours: "Daily 07:00–19:30", office: "Ticket office, Pier 2, Tidepool Harbour" };
}

/**
 * Dates without time zones: "YYYY-MM-DD" strings and their weekdays.
 */
export class FerryCalendar {
  /** Tests set this to pin today. */
  static todayOverride = null;

  static today() {
    if (FerryCalendar.todayOverride) return FerryCalendar.todayOverride;
    const now = new Date();
    return FerryCalendar.iso(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  static iso(y, m, d) {
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  static parse(date) {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const [y, m, d] = date.split("-").map(Number);
    const value = new Date(Date.UTC(y, m - 1, d));
    return value.getUTCMonth() === m - 1 && value.getUTCDate() === d ? value : null;
  }

  static addDays(date, days) {
    const value = FerryCalendar.parse(date);
    value.setUTCDate(value.getUTCDate() + days);
    return FerryCalendar.iso(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  }

  static diffDays(from, to) {
    return Math.round((FerryCalendar.parse(to) - FerryCalendar.parse(from)) / 86_400_000);
  }

  static label(date) {
    return FerryCalendar.parse(date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  }

  static isSunday(date) {
    return FerryCalendar.parse(date).getUTCDay() === 0;
  }
}

/**
 * Money as the page shows it.
 */
export function dollars(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * The booking office: sailings, quotes and bookings, over a store of bookings.
 */
export class FerryOffice {
  /**
   * :param store: {bookings: []}. The page passes its own; the bridge a fresh one.
   */
  constructor(store = { bookings: FerryOffice.seedBookings() }) {
    this.store = store;
    this.sequence = 4800;
  }

  /** Bookings already made by other passengers, so some sailings are nearly full. */
  static seedBookings() {
    const today = FerryCalendar.today();
    const date = FerryCalendar.addDays(today, 1);
    return [
      { code: "TP-4791", route: "harbour-gull", date, time: "09:30", people: 116, cars: 0, bikes: 4, name: "Coach party", email: "" },
      { code: "TP-4792", route: "harbour-kelp", date, time: "13:30", people: 20, cars: 5, bikes: 0, name: "Rally club", email: "" },
    ];
  }

  /**
   * The sailings on one route on one date, with places left.
   *
   * :return: {ok, route, date, dateLabel, sailings: [...]} or {ok: false, reason, field}.
   */
  findSailings(route, date) {
    const checked = this.checkRouteDate(route, date);
    if (!checked.ok) return checked;
    const info = FerryData.ROUTES[route];
    const times = info.times.filter((time) => !(FerryCalendar.isSunday(date) && info.notSunday.includes(time)));
    const last = times[times.length - 1];
    return {
      ok: true,
      route,
      routeName: info.name,
      date,
      dateLabel: FerryCalendar.label(date),
      minutes: info.minutes,
      sailings: times.map((time) => ({
        time,
        placesLeft: FerryData.SEATS - this.taken(route, date, time, "people"),
        carSpacesLeft: info.cars ? FerryData.CARS_PER_SAILING - this.taken(route, date, time, "cars") : 0,
        bikesAllowed: time !== last,
        lastSailing: time === last,
      })),
    };
  }

  taken(route, date, time, field) {
    return this.store.bookings.filter((b) => b.route === route && b.date === date && b.time === time).reduce((sum, b) => sum + b[field], 0);
  }

  checkRouteDate(route, date) {
    if (!FerryData.ROUTES[route]) return { ok: false, reason: `There is no route "${route}".`, field: "route" };
    if (!FerryCalendar.parse(date)) return { ok: false, reason: "Give the date as YYYY-MM-DD.", field: "date" };
    const ahead = FerryCalendar.diffDays(FerryCalendar.today(), date);
    if (ahead < 0) return { ok: false, reason: "That date has passed.", field: "date" };
    if (ahead > FerryData.BOOK_DAYS_AHEAD) return { ok: false, reason: `Sailings can be booked at most ${FerryData.BOOK_DAYS_AHEAD} days ahead.`, field: "date" };
    return { ok: true };
  }

  /**
   * Price a trip and check every rule, without booking.
   *
   * :param trip: route, date, time, adults, children, infants, bikes, cars, returnTrip.
   * :return: {ok, totalCents, total, lines, ...} or {ok: false, reason, field}.
   */
  quote(trip) {
    const { route, date, time, adults = 0, children = 0, infants = 0, bikes = 0, cars = 0, returnTrip = false } = trip;
    const day = this.findSailings(route, date);
    if (!day.ok) return day;
    const sailing = day.sailings.find((s) => s.time === time);
    if (!sailing) return { ok: false, reason: `There is no ${time} sailing on ${day.routeName} on ${day.dateLabel}. Times that day: ${day.sailings.map((s) => s.time).join(", ")}.`, field: "time" };
    for (const [field, value] of Object.entries({ adults, children, infants, bikes, cars })) {
      if (!Number.isInteger(value) || value < 0) return { ok: false, reason: `${field} must be a whole number, 0 or more.`, field };
    }
    if (adults < 1) return { ok: false, reason: "Every booking needs at least one adult.", field: "adults" };
    const people = adults + children + infants;
    if (people > 20) return { ok: false, reason: "Online bookings are for up to 20 people. Call the office for groups.", field: "adults" };
    const info = FerryData.ROUTES[route];
    if (cars > 0 && !info.cars) return { ok: false, reason: "Cars are carried only between Tidepool Harbour and Kelp Point.", field: "cars" };
    if (cars > 2) return { ok: false, reason: "At most 2 cars per booking.", field: "cars" };
    if (bikes > 0 && !sailing.bikesAllowed) return { ok: false, reason: `Bikes are not carried on the last sailing of the day (${time}).`, field: "bikes" };
    if (people > sailing.placesLeft) return { ok: false, reason: `Only ${sailing.placesLeft} places are left on the ${time}.`, field: "adults" };
    if (cars > sailing.carSpacesLeft) return { ok: false, reason: `Only ${sailing.carSpacesLeft} car spaces are left on the ${time}.`, field: "cars" };
    let back = null;
    if (returnTrip) {
      const reverse = Object.keys(FerryData.ROUTES).find((key) => key === route.split("-").reverse().join("-"));
      const backDay = this.findSailings(reverse, date);
      const after = backDay.sailings.filter((s) => s.time > time);
      if (!after.length) return { ok: false, reason: "No return sailing leaves later that day.", field: "returnTrip" };
      back = { route: reverse, times: after.map((s) => s.time) };
    }
    const adult = FerryData.ADULT_CENTS[route];
    const child = Math.round(adult / 2);
    const lines = [
      { item: `Adults × ${adults}`, cents: adults * adult },
      { item: `Children 5–15 × ${children}`, cents: children * child },
      { item: `Under 5 × ${infants}`, cents: 0 },
      { item: `Bikes × ${bikes}`, cents: bikes * FerryData.BIKE_CENTS },
      { item: `Cars × ${cars}`, cents: cars * FerryData.CAR_CENTS },
    ].filter((line) => !line.item.endsWith("× 0"));
    const oneWay = lines.reduce((sum, line) => sum + line.cents, 0);
    const totalCents = returnTrip ? Math.round(oneWay * FerryData.RETURN_FACTOR) : oneWay;
    return {
      ok: true,
      route,
      routeName: day.routeName,
      date,
      dateLabel: day.dateLabel,
      time,
      returnTrip,
      returnSailings: back,
      lines: lines.map((line) => ({ item: line.item, amount: dollars(line.cents) })),
      oneWay: dollars(oneWay),
      total: dollars(totalCents),
      totalCents,
    };
  }

  /**
   * Check a booking without making it: the quote, plus the passenger details.
   *
   * :return: The quote with name and email, or {ok: false, reason, field}.
   */
  checkBooking(details) {
    const quote = this.quote(details);
    if (!quote.ok) return quote;
    const name = String(details.name || "").trim();
    const email = String(details.email || "").trim();
    if (name.length < 2) return { ok: false, reason: "Give the lead passenger's name.", field: "name" };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, reason: "Give a valid email address for the tickets.", field: "email" };
    if (details.expectedTotalCents !== undefined && details.expectedTotalCents !== quote.totalCents) {
      return { ok: false, reason: `The price is now ${quote.total}, not ${dollars(details.expectedTotalCents)}. Confirm the new price first.`, field: "expectedTotalCents" };
    }
    return { ...quote, name, email };
  }

  /**
   * Book a trip. Cannot be undone online.
   *
   * :return: The booking receipt, or {ok: false, reason, field}.
   */
  book(details) {
    const checked = this.checkBooking(details);
    if (!checked.ok) return checked;
    this.sequence += 1;
    const code = `TP-${this.sequence}`;
    const people = details.adults + (details.children || 0) + (details.infants || 0);
    this.store.bookings.push({ code, route: checked.route, date: checked.date, time: checked.time, people, cars: details.cars || 0, bikes: details.bikes || 0, name: checked.name, email: checked.email });
    return { ok: true, code, routeName: checked.routeName, dateLabel: checked.dateLabel, date: checked.date, time: checked.time, total: checked.total, returnTrip: checked.returnTrip, name: checked.name };
  }

  /**
   * The public facts: routes, fares, rules, what is not offered, and contact details.
   */
  facts() {
    const today = FerryCalendar.today();
    return {
      today,
      todayLabel: FerryCalendar.label(today),
      lastBookableDate: FerryCalendar.addDays(today, FerryData.BOOK_DAYS_AHEAD),
      routes: Object.entries(FerryData.ROUTES).map(([id, r]) => ({ id, name: r.name, minutes: r.minutes, carsCarried: r.cars, dailyTimes: r.times, notOnSundays: r.notSunday })),
      fares: {
        adultOneWay: Object.fromEntries(Object.entries(FerryData.ADULT_CENTS).map(([id, c]) => [id, dollars(c)])),
        child5to15: "half the adult fare",
        under5: "free",
        bike: dollars(FerryData.BIKE_CENTS),
        car: dollars(FerryData.CAR_CENTS),
        returnTicket: `${FerryData.RETURN_FACTOR} × one-way`,
      },
      rules: FerryData.RULES,
      notOffered: FerryData.NOT_OFFERED,
      contact: FerryData.CONTACT,
    };
  }
}
