// Registers Tidepool Ferries' operations with the agent runtime. agent-manifest.json loads
// this module through "actions.module"; only names in "actions.agentTools" become
// website_<name> tools. Each action wraps the page object's own method.
import { App } from "./js/app.js";
import { FerryData } from "./js/ferries.js";

const ROUTE = {
  type: "string",
  enum: Object.keys(FerryData.ROUTES),
  description: "Route id from website_get_ferry_facts, such as harbour-gull.",
};
const DATE = { type: "string", format: "date", description: "Sailing date as YYYY-MM-DD. Work it out from today in website_get_ferry_facts." };
const COUNT = (what) => ({ type: "integer", minimum: 0, maximum: 20, description: what });

const TRIP_PROPERTIES = {
  route: ROUTE,
  date: DATE,
  time: { type: "string", minLength: 4, maxLength: 5, description: "Departure time as HH:MM, from website_find_sailings." },
  adults: { type: "integer", minimum: 1, maximum: 20, description: "Adults (16 and over)." },
  children: COUNT("Children aged 5 to 15."),
  infants: COUNT("Children under 5 (free)."),
  bikes: COUNT("Bikes."),
  cars: { type: "integer", minimum: 0, maximum: 2, description: "Cars (Kelp Point route only)." },
  returnTrip: { type: "boolean", description: "True for a same-day return ticket." },
};

/**
 * The site's actions.
 */
class SiteActions {
  static registerActions(actions) {
    actions.register({
      name: "get_ferry_facts",
      description: "Read today's date, the routes and their daily times, fares, rules, what Tidepool Ferries does not offer, contact details and the latest booking made on this page. Call it before answering about routes, fares or rules, and again in each turn that needs it.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => App.page.getState(),
    });
    actions.register({
      name: "find_sailings",
      description: "List the sailings on one route on one date, with places left, car spaces and whether bikes are carried. Changes nothing.",
      effect: "read",
      inputSchema: { type: "object", additionalProperties: false, required: ["route", "date"], properties: { route: ROUTE, date: DATE } },
      execute: (args) => App.page.findSailings(args.route, args.date),
    });
    actions.register({
      name: "quote_trip",
      description: "Price a trip and check every rule, without booking. Returns the total with totalCents, or ok false with the reason. Changes nothing.",
      effect: "read",
      inputSchema: { type: "object", additionalProperties: false, required: ["route", "date", "time", "adults"], properties: TRIP_PROPERTIES },
      execute: (args) => App.page.quote(args),
    });
    actions.register({
      name: "book_trip",
      description: "Book a trip. First ask for the lead passenger's name and email. In the turn you call it, first call website_quote_trip with the same trip and wait for it: pass its totalCents as expectedTotalCents. The browser asks the visitor to confirm. Bookings cannot be changed or refunded online. Returns the booking code.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["route", "date", "time", "adults", "name", "email", "expectedTotalCents"],
        properties: {
          ...TRIP_PROPERTIES,
          name: { type: "string", minLength: 1, maxLength: 80, description: "Lead passenger's name, as the visitor gave it." },
          email: { type: "string", minLength: 3, maxLength: 120, description: "Email for the tickets, as the visitor gave it." },
          expectedTotalCents: { type: "integer", minimum: 0, maximum: 1000000, description: "totalCents from website_quote_trip in this turn." },
        },
      },
      execute: (args) => App.page.book(args),
    });
  }
}

export const registerActions = SiteActions.registerActions;
