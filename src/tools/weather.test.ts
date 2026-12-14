import { describe, expect, test, afterEach } from "bun:test";
import {
	addCalendarDays,
	dateKeyInTimeZone,
	isValidISODate,
	weatherCodeDescription,
	weatherTool,
} from "./weather.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("Weather tool", () => {
	test("computes tomorrow using the destination timezone and calendar date", () => {
		expect(dateKeyInTimeZone(new Date("2026-10-31T21:30:00.000Z"), "Europe/Istanbul")).toBe("2026-11-01");
		expect(addCalendarDays("2026-10-31", 1)).toBe("2026-11-01");
		expect(addCalendarDays("2026-12-31", 1)).toBe("2027-01-01");
	});

	test("validates explicit calendar dates, including leap days", () => {
		expect(isValidISODate("2028-02-29")).toBe(true);
		expect(isValidISODate("2027-02-29")).toBe(false);
		expect(isValidISODate("2026-13-01")).toBe(false);
	});

	test("maps WMO codes to Turkish conditions", () => {
		expect(weatherCodeDescription(0)).toBe("Açık");
		expect(weatherCodeDescription(61)).toBe("Hafif yağmurlu");
		expect(weatherCodeDescription(95)).toBe("Gök gürültülü fırtına");
		expect(weatherCodeDescription(999)).toContain("999");
	});

	test("returns the actual requested day's forecast and source metadata", async () => {
		const calls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			calls.push(url);
			if (url.startsWith("https://geocoding-api.open-meteo.com/")) {
				return new Response(
					JSON.stringify({
						results: [{
							name: "İstanbul",
							latitude: 41.01,
							longitude: 28.95,
							country: "Türkiye",
							admin1: "İstanbul",
							timezone: "Europe/Istanbul",
						}],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					timezone: "Europe/Istanbul",
					current: { time: "2026-10-31T19:00", temperature_2m: 13.7, weather_code: 3, wind_speed_10m: 11.5 },
					daily: {
						time: ["2026-10-31", "2026-11-01"],
						weather_code: [3, 61],
						temperature_2m_min: [13.1, 13.3],
						temperature_2m_max: [16.1, 18.2],
						apparent_temperature_min: [12.1, 12.3],
						apparent_temperature_max: [14.4, 17.1],
						precipitation_probability_max: [20, 8],
						precipitation_sum: [0.3, 0.1],
						wind_speed_10m_max: [13.2, 14.7],
						wind_gusts_10m_max: [25.9, 28.1],
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as typeof fetch;

		const result = await weatherTool.execute(
			{ location: "İstanbul, Türkiye", date: "2026-11-01" },
			{ cwd: "/", env: {}, readFileState: new Map() },
		);
		expect(result.isError).toBe(false);
		expect(result.content).toContain("2026-11-01 (Pazar)");
		expect(result.content).toContain("Hafif yağmurlu");
		expect(result.content).toContain("13,3–18,2 °C");
		expect(result.content).toContain("%8");
		expect(result.content).toContain("14,7 km/sa");
		expect(result.content).toContain("Open-Meteo");
		expect(calls).toHaveLength(2);
		expect(calls[0]).toContain("name=%C4%B0stanbul");
		expect(calls[0]).toContain("countryCode=TR");
		expect(calls[1]).toContain("timezone=Europe%2FIstanbul");
	});


	test("picks the major city when the localized name breaks an exact match", async () => {
		const forecastUrls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.startsWith("https://geocoding-api.open-meteo.com/")) {
				// The API localizes names, so the Serbian capital arrives as
				// "Belgrad" and must not lose to the exact-name US town.
				return new Response(
					JSON.stringify({
						results: [
							{
								name: "Belgrad",
								latitude: 44.8,
								longitude: 20.46,
								country: "Sırbistan",
								admin1: "Central Serbia",
								timezone: "Europe/Belgrade",
								population: 1273651,
							},
							{
								name: "Belgrade",
								latitude: 45.77,
								longitude: -111.18,
								country: "Amerika Birleşik Devletleri",
								admin1: "Montana",
								timezone: "America/Denver",
								population: 755,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			forecastUrls.push(url);
			return new Response(
				JSON.stringify({
					timezone: "Europe/Belgrade",
					daily: {
						time: ["2026-11-01"],
						weather_code: [51],
						temperature_2m_min: [8],
						temperature_2m_max: [10.7],
						apparent_temperature_min: [6],
						apparent_temperature_max: [8.6],
						precipitation_probability_max: [97],
						precipitation_sum: [1.8],
						wind_speed_10m_max: [11.5],
						wind_gusts_10m_max: [20],
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as typeof fetch;

		const result = await weatherTool.execute(
			{ location: "Belgrade", date: "2026-11-01" },
			{ cwd: "/", env: {}, readFileState: new Map() },
		);

		expect(result.isError).toBe(false);
		expect(result.content).toContain("Sırbistan");
		expect(result.content).not.toContain("Montana");
		expect(forecastUrls[0]).toContain("timezone=Europe%2FBelgrade");
	});

	test("omitting date queries tomorrow in the destination's timezone", async () => {
		const today = dateKeyInTimeZone(new Date(), "Europe/Istanbul");
		const tomorrow = addCalendarDays(today, 1);
		const urls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			urls.push(url);
			if (url.startsWith("https://geocoding-api.open-meteo.com/")) {
				return new Response(
					JSON.stringify({
						results: [{
							name: "İstanbul",
							latitude: 41.01,
							longitude: 28.95,
							country: "Türkiye",
							timezone: "Europe/Istanbul",
						}],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					timezone: "Europe/Istanbul",
					daily: {
						time: [today, tomorrow],
						weather_code: [3, 0],
						temperature_2m_min: [10, 11],
						temperature_2m_max: [15, 18],
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as typeof fetch;

		const result = await weatherTool.execute(
			{ location: "İstanbul, Türkiye" },
			{ cwd: "/", env: {}, readFileState: new Map() },
		);
		expect(result.isError).toBe(false);
		expect(result.content).toContain(tomorrow);
		expect(result.content).toContain("Durum: Açık");
		expect(urls).toHaveLength(2);
		expect(urls[1]).toContain("timezone=Europe%2FIstanbul");
	});

	test("rejects invalid dates before making network requests", async () => {
		const fetchSpy = () => {
			throw new Error("fetch should not be called");
		};
		globalThis.fetch = fetchSpy as unknown as typeof fetch;
		const result = await weatherTool.execute(
			{ location: "İstanbul", date: "2026-02-30" },
			{ cwd: "/", env: {}, readFileState: new Map() },
		);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("YYYY-MM-DD");
	});

	test("reports service failures rather than fabricating forecast data", async () => {
		globalThis.fetch = (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
		const result = await weatherTool.execute(
			{ location: "İstanbul" },
			{ cwd: "/", env: {}, readFileState: new Map() },
		);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Tahmin uydurma");
	});
});
