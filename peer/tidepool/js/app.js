// The Tidepool Ferries page: timetable, fare check and booking form. App.page is the one
// running page object; the page's own forms and the assistant's actions both call it.
import { FerryOffice, FerryCalendar, FerryData } from "./ferries.js";

/**
 * The running page.
 */
export class FerryPage {
  constructor(doc) {
    this.doc = doc;
    this.office = new FerryOffice();
    this.latestBooking = null;
    this.el = (id) => doc.getElementById(id);
  }

  /** Fill the selects and wire the forms. */
  start() {
    const routes = Object.entries(FerryData.ROUTES);
    for (const id of ["tt-route", "bk-route"]) {
      const select = this.el(id);
      for (const [value, info] of routes) {
        const option = this.doc.createElement("option");
        option.value = value;
        option.textContent = info.name;
        select.append(option);
      }
    }
    const tomorrow = FerryCalendar.addDays(FerryCalendar.today(), 1);
    for (const id of ["tt-date", "bk-date"]) {
      this.el(id).value = tomorrow;
      this.el(id).min = FerryCalendar.today();
      this.el(id).max = FerryCalendar.addDays(FerryCalendar.today(), FerryData.BOOK_DAYS_AHEAD);
    }
    this.renderRules();
    this.el("tt-form").addEventListener("submit", (event) => {
      event.preventDefault();
      this.showTimetable(this.el("tt-route").value, this.el("tt-date").value);
    });
    this.el("bk-form").addEventListener("input", () => this.showQuote());
    this.el("bk-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const result = this.book(this.formDetails());
      if (!result.ok) this.el("bk-message").textContent = result.reason;
    });
    this.showTimetable(this.el("tt-route").value, tomorrow);
    this.showQuote();
    return this;
  }

  renderRules() {
    const list = this.el("rules-list");
    for (const rule of FerryData.RULES) {
      const item = this.doc.createElement("li");
      item.textContent = rule;
      list.append(item);
    }
    const missing = this.el("not-offered");
    missing.textContent = `Not available here: ${FerryData.NOT_OFFERED.join("; ")}.`;
    this.el("contact").textContent = `${FerryData.CONTACT.office}. ${FerryData.CONTACT.phone}, ${FerryData.CONTACT.hours}.`;
  }

  showTimetable(route, date) {
    const result = this.office.findSailings(route, date);
    const body = this.el("tt-body");
    body.replaceChildren();
    this.el("tt-message").textContent = result.ok ? `${result.routeName}, ${result.dateLabel}, ${result.minutes} minutes.` : result.reason;
    if (!result.ok) return result;
    for (const sailing of result.sailings) {
      const row = this.doc.createElement("tr");
      for (const text of [sailing.time, String(sailing.placesLeft), sailing.bikesAllowed ? "Yes" : "No (last sailing)", FerryData.ROUTES[route].cars ? String(sailing.carSpacesLeft) : "—"]) {
        const cell = this.doc.createElement("td");
        cell.textContent = text;
        row.append(cell);
      }
      body.append(row);
    }
    return result;
  }

  formDetails() {
    const number = (id) => Number.parseInt(this.el(id).value || "0", 10) || 0;
    return {
      route: this.el("bk-route").value,
      date: this.el("bk-date").value,
      time: this.el("bk-time").value.trim(),
      adults: number("bk-adults"),
      children: number("bk-children"),
      infants: number("bk-infants"),
      bikes: number("bk-bikes"),
      cars: number("bk-cars"),
      returnTrip: this.el("bk-return").checked,
      name: this.el("bk-name").value,
      email: this.el("bk-email").value,
    };
  }

  showQuote() {
    const quote = this.office.quote(this.formDetails());
    this.el("bk-quote").textContent = quote.ok ? `Total ${quote.total}${quote.returnTrip ? " (return)" : ""}` : quote.reason;
  }

  /** Plain JSON state for the assistant. */
  getState() {
    return { ...this.office.facts(), latestBooking: this.latestBooking ? { ...this.latestBooking } : null };
  }

  findSailings(route, date) {
    return this.office.findSailings(route, date);
  }

  quote(trip) {
    return this.office.quote(trip);
  }

  checkBooking(details) {
    return this.office.checkBooking(details);
  }

  /** Book and show the receipt where the page's own form would. */
  book(details) {
    const result = this.office.book(details);
    this.el("bk-message").textContent = "";
    if (!result.ok) return result;
    this.latestBooking = result;
    this.el("bk-receipt").hidden = false;
    this.el("bk-receipt").textContent = `Booked ${result.code}: ${result.routeName}, ${result.dateLabel} at ${result.time}, ${result.total}. Tickets go to the email you gave.`;
    this.showTimetable(this.el("tt-route").value, this.el("tt-date").value);
    return result;
  }
}

export class App {
  static page = null;
}

App.page = new FerryPage(document).start();
