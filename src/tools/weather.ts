import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const GEOCODING_ENDPOINT = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const REQUEST_TIMEOUT_MS = 15_000;
const FORECAST_DAYS = 16;
const COUNTRY_CODE_ALIASES: Record<string, string> = {
	"türkiye": "TR",
	"turkiye": "TR",
	"turkey": "TR",
	"serbia": "RS",
	"sırbistan": "RS",
	"united kingdom": "GB",
	"great britain": "GB",
	"uk": "GB",
	"england": "GB",
	"united states": "US",
	"united states of america": "US",
	"usa": "US",
	"germany": "DE",
	"deutschland": "DE",
	"france": "FR",
	"italy": "IT",
	"italia": "IT",
	"spain": "ES",
	"españa": "ES",
	"greece": "GR",
	"romania": "RO",
	"bulgaria": "BG",
	"netherlands": "NL",
	"the netherlands": "NL",
	"austria": "AT",
};

type GeocodingResult = {
	name: string;
	latitude: number;
	longitude: number;
	country?: string;
	admin1?: string;
	timezone?: string;
	population?: number;
};

type ForecastPayload = {
	timezone?: string;
	current?: {
		time?: string;
		temperature_2m?: number;
		apparent_temperature?: number;
		relative_humidity_2m?: number;
		weather_code?: number;
		wind_speed_10m?: number;
	};
	daily?: Record<string, unknown>;
};

const WEATHER_CODES: Record<number, string> = {
	0: "Açık",
	1: "Az bulutlu",
	2: "Parçalı bulutlu",
	3: "Kapalı",
	45: "Sisli",
	48: "Kırağı bırakan sis",
	51: "Hafif çisenti",
	53: "Orta şiddette çisenti",
	55: "Kuvvetli çisenti",
	56: "Hafif donan çisenti",
	57: "Kuvvetli donan çisenti",
	61: "Hafif yağmurlu",
	63: "Orta şiddette yağmurlu",
	65: "Kuvvetli yağmurlu",
	66: "Hafif donan yağmur",
	67: "Kuvvetli donan yağmur",
	71: "Hafif kar yağışlı",
	73: "Orta şiddette kar yağışlı",
	75: "Kuvvetli kar yağışlı",
	77: "Kar taneleri",
	80: "Hafif sağanak yağışlı",
	81: "Orta şiddette sağanak yağışlı",
	82: "Kuvvetli sağanak yağışlı",
	85: "Hafif kar sağanağı",
	86: "Kuvvetli kar sağanağı",
	95: "Gök gürültülü fırtına",
	96: "Hafif dolulu gök gürültülü fırtına",
	99: "Kuvvetli dolulu gök gürültülü fırtına",
};

export function weatherCodeDescription(code: unknown): string {
	return typeof code === "number" && Number.isFinite(code)
		? (WEATHER_CODES[code] ?? `Bilinmeyen hava kodu (${code})`)
		: "Belirtilmemiş";
}

export function isValidISODate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00.000Z`);
	return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function addCalendarDays(isoDate: string, days: number): string {
	const parsed = new Date(`${isoDate}T12:00:00.000Z`);
	parsed.setUTCDate(parsed.getUTCDate() + days);
	return parsed.toISOString().slice(0, 10);
}

export function dateKeyInTimeZone(now: Date, timeZone: string): string {
	const parts = new Intl.DateTimeFormat("en", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(now);
	const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
	return `${value("year")}-${value("month")}-${value("day")}`;
}

function numericAt(values: unknown, index: number): number | undefined {
	if (!Array.isArray(values)) return undefined;
	const value = values[index];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function fmt(value: number | undefined, digits = 1): string {
	return value === undefined
		? "veri yok"
		: new Intl.NumberFormat("tr-TR", { maximumFractionDigits: digits }).format(value);
}

function describeDate(isoDate: string): string {
	const date = new Date(`${isoDate}T12:00:00.000Z`);
	const weekday = new Intl.DateTimeFormat("tr-TR", { timeZone: "UTC", weekday: "long" }).format(date);
	return `${isoDate} (${weekday})`;
}

function weatherError(message: string): ToolResultData {
	return { content: message, isError: true };
}

async function fetchJson<T>(url: URL, signal: AbortSignal): Promise<T> {
	const response = await fetch(url, {
		method: "GET",
		headers: { Accept: "application/json", "User-Agent": "Nakata-Weather/1.0" },
		signal,
	});
	if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
	return (await response.json()) as T;
}

async function executeWeather(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResultData> {
	const location = typeof input.location === "string" ? input.location.trim() : "";
	if (!location) return weatherError("location is required (for example: Istanbul, Türkiye).");

	const requestedDate = typeof input.date === "string" ? input.date.trim() : "";
	if (requestedDate && !isValidISODate(requestedDate)) {
		return weatherError("date must use YYYY-MM-DD format and be a real calendar date.");
	}
	const countryCode = typeof input.country_code === "string" ? input.country_code.trim().toUpperCase() : "";
	if (countryCode && !/^[A-Z]{2}$/.test(countryCode)) {
		return weatherError("country_code must be a two-letter ISO country code.");
	}

	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;

	try {
		const locationParts = location.split(",").map((part) => part.trim()).filter(Boolean);
		const requestedName = locationParts[0] ?? location;
		const countryQualifier = locationParts.slice(1).join(",").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("en");
		const resolvedCountryCode =
			countryCode ||
			(/^[A-Z]{2}$/.test(countryQualifier.toUpperCase())
				? countryQualifier.toUpperCase()
				: COUNTRY_CODE_ALIASES[countryQualifier]);

		const geocodingUrl = new URL(GEOCODING_ENDPOINT);
		geocodingUrl.searchParams.set("name", resolvedCountryCode ? requestedName : location);
		geocodingUrl.searchParams.set("count", "5");
		geocodingUrl.searchParams.set("language", "tr");
		geocodingUrl.searchParams.set("format", "json");
		if (resolvedCountryCode) geocodingUrl.searchParams.set("countryCode", resolvedCountryCode);

		const geocoding = await fetchJson<{ results?: GeocodingResult[] }>(geocodingUrl, signal);
		const candidates = Array.isArray(geocoding.results) ? geocoding.results : [];
		if (candidates.length === 0) {
			return weatherError(`Konum bulunamadı: ${location}. İl/şehir ve ülke adıyla tekrar deneyin.`);
		}

		// Disambiguation is by population, not by an exact name match. The
		// geocoding endpoint already filtered by name, so every candidate
		// deserves consideration; an exact match alone picked Belgrade,
		// Montana (8k) over Belgrade, Serbia (1.27M) because `language=tr`
		// localizes the Serbian capital to "Belgrad", which never equals the
		// queried "Belgrade". Population keeps the intended major city.
		const place = [...candidates].sort(
			(left, right) => (right.population ?? 0) - (left.population ?? 0),
		)[0]!;
		const timeZone = place.timezone || "UTC";

		const forecastUrl = new URL(FORECAST_ENDPOINT);
		forecastUrl.searchParams.set("latitude", String(place.latitude));
		forecastUrl.searchParams.set("longitude", String(place.longitude));
		forecastUrl.searchParams.set("timezone", timeZone);
		forecastUrl.searchParams.set("forecast_days", String(FORECAST_DAYS));
		forecastUrl.searchParams.set("temperature_unit", "celsius");
		forecastUrl.searchParams.set("wind_speed_unit", "kmh");
		forecastUrl.searchParams.set("precipitation_unit", "mm");
		forecastUrl.searchParams.set("current", "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m");
		forecastUrl.searchParams.set(
			"daily",
			[
				"weather_code",
				"temperature_2m_max",
				"temperature_2m_min",
				"apparent_temperature_max",
				"apparent_temperature_min",
				"precipitation_probability_max",
				"precipitation_sum",
				"wind_speed_10m_max",
				"wind_gusts_10m_max",
			].join(","),
		);

		const forecast = await fetchJson<ForecastPayload>(forecastUrl, signal);
		const daily = forecast.daily;
		const dates = Array.isArray(daily?.time) ? daily.time.filter((value): value is string => typeof value === "string") : [];
		const today = dateKeyInTimeZone(new Date(), timeZone);
		const targetDate = requestedDate || addCalendarDays(today, 1);
		const index = dates.indexOf(targetDate);
		if (index < 0) {
			return weatherError(
				`Open-Meteo bu tarih için tahmin döndürmedi: ${targetDate}. Mevcut tahmin aralığı: ${dates[0] ?? "?"} – ${dates.at(-1) ?? "?"}.`,
			);
		}

		const label = [place.name, place.admin1 && place.admin1 !== place.name ? place.admin1 : "", place.country ?? ""]
			.filter(Boolean)
			.join(", ");
		const minimum = numericAt(daily?.temperature_2m_min, index);
		const maximum = numericAt(daily?.temperature_2m_max, index);
		const feelsLikeMin = numericAt(daily?.apparent_temperature_min, index);
		const feelsLikeMax = numericAt(daily?.apparent_temperature_max, index);
		const rainChance = numericAt(daily?.precipitation_probability_max, index);
		const rainAmount = numericAt(daily?.precipitation_sum, index);
		const wind = numericAt(daily?.wind_speed_10m_max, index);
		const gusts = numericAt(daily?.wind_gusts_10m_max, index);
		const code = numericAt(daily?.weather_code, index);

		const lines = [
			`Canlı hava tahmini — ${label}`,
			`Tarih: ${describeDate(targetDate)} | Yerel saat dilimi: ${timeZone}`,
			`Durum: ${weatherCodeDescription(code)}`,
			`Sıcaklık: ${fmt(minimum)}–${fmt(maximum)} °C`,
		];
		if (feelsLikeMin !== undefined && feelsLikeMax !== undefined) {
			lines.push(`Hissedilen: ${fmt(feelsLikeMin)}–${fmt(feelsLikeMax)} °C`);
		}
		if (rainChance !== undefined) lines.push(`En yüksek yağış olasılığı: %${fmt(rainChance, 0)}`);
		if (rainAmount !== undefined) lines.push(`Beklenen yağış miktarı: ${fmt(rainAmount)} mm`);
		if (wind !== undefined) lines.push(`En yüksek rüzgâr: ${fmt(wind)} km/sa`);
		if (gusts !== undefined) lines.push(`Rüzgâr hamlesi: ${fmt(gusts)} km/sa`);

		const current = forecast.current;
		if (current && typeof current.temperature_2m === "number") {
			lines.push(
				`Şu an (${current.time ?? "yerel saat"}): ${fmt(current.temperature_2m)} °C, ${weatherCodeDescription(current.weather_code)}, rüzgâr ${fmt(current.wind_speed_10m)} km/sa`,
			);
		}
		lines.push(
			"Kaynak: Open-Meteo Geocoding API ve Forecast API (gerçek zamanlı sorgu). Değerleri yalnızca bu verilerden aktar; eksik alanları tahmin etme.",
			"Kaynak bağlantıları: https://open-meteo.com/en/docs/geocoding-api | https://open-meteo.com/en/docs",
		);
		return { content: lines.join("\n"), isError: false };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return weatherError(`Hava durumu servisine ulaşılamadı: ${message}. Tahmin uydurma; kullanıcıya verinin şu anda alınamadığını söyle.`);
	}
}

export const weatherTool: Tool = {
	name: "Weather",
	description:
		"Get current conditions and a real daily weather forecast for a named city or place. " +
		"Uses Open-Meteo geocoding and forecast APIs (no API key). " +
		"If date is omitted, returns the next calendar day in the destination's local timezone. " +
		"Always use this tool for ordinary weather and forecast questions instead of guessing from general web search.",
	inputSchema: {
		type: "object",
		properties: {
			location: {
				type: "string",
				description: "City or place name, ideally with country (for example: Istanbul, Türkiye).",
			},
			date: {
				type: "string",
				description: "Optional target date in YYYY-MM-DD. Omit for tomorrow in the place's local timezone.",
			},
			country_code: {
				type: "string",
				description: "Optional two-letter ISO country code to disambiguate the place, e.g. TR.",
			},
		},
		required: ["location"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,
	execute: executeWeather,
};
