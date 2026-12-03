/**
 * Marketing service: regions (All-India and the cities), festivals and their posters.
 * Festivals are registered by hand; for All-India the festival finder can also suggest them for approval.
 */

import type {
  AdPopup, AdPopupAudience, AdPopupBody, AdPopupHistory, AdPopupSettings, AdPopupTarget, AdTaskAlertSettings, AdTaskAlertTemplate,
  AdAssignPopup, AdPopupCities, AdPopupTemplate, AdPopupTemplateBody, AdWeekendPopups, AdWeekendDay, AdWeekendPlan, AdWeekendPlanBody, AdRecipientPage, AdCommercialReport, AdRates, CityEvent, CitySummary, FestivalFinderStatus, FestivalWhatsAppStatus, PosterAgentStatus, PosterInfo, PosterScanStatus,
  SeedConfig, SeedContact, SeedContactsPage, SeedFestivalCalendar, SeedFestivalDay, SeedService, SeedStatus, SeedTemplateView,
} from "../types";

export function createMarketingService(
  request: <T>(method: string, path: string, body?: unknown, serviceUrl?: string) => Promise<T>,
  serviceUrl?: string
) {
  const get = <T>(path: string) => request<T>("GET", path, undefined, serviceUrl);
  const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body, serviceUrl);
  const put = <T>(path: string, body?: unknown) => request<T>("PUT", path, body, serviceUrl);
  const del = <T>(path: string) => request<T>("DELETE", path, undefined, serviceUrl);
  const id = (eventId: string) => encodeURIComponent(eventId);

  return {
    /** What the Advertisement Agent's AI cost (OpenRouter), and its rate card. */
    commercials: () => get<AdCommercialReport>("/api/advestiment/commercials"),
    saveCommercialRates: (body: AdRates) => put<AdRates>("/api/advestiment/commercials/rates", body),
    /** All-India and the cities, with their upcoming festivals. */
    cities: () => get<CitySummary[]>("/api/advestiment/cities"),
    addCity: (city_name: string, state?: string) =>
      post<CitySummary>("/api/advestiment/cities/add", { city_name, state: state || undefined }),

    /** Festivals of a region (All-India or a city) in a month. */
    events: (city: string, year?: number, month?: number) => {
      const q = new URLSearchParams();
      if (year) q.set("year", String(year));
      if (month) q.set("month", String(month));
      const qs = q.toString() ? `?${q.toString()}` : "";
      return get<CityEvent[]>(`/api/advestiment/events/${encodeURIComponent(city)}${qs}`);
    },

    /** Register a festival for one day or several (date_end); the poster agent then designs its poster. */
    registerEvent: (payload: { city: string; date: string; date_end?: string; make_poster?: boolean; title: string; description?: string; discount_code?: string }) =>
      post<CityEvent>("/api/advestiment/events/register", payload),
    updateRegisteredEvent: (eventId: string, payload: { title: string; description?: string; discount_code?: string }) =>
      put<CityEvent>(`/api/advestiment/events/register/${id(eventId)}`, payload),
    deleteEvent: (eventId: string) => del<{ ok: boolean; id: string }>(`/api/advestiment/events/detail/${id(eventId)}`),

    /** Admin decision on a festival suggested by the All-India festival finder. */
    approveEvent: (eventId: string) => post<CityEvent>(`/api/advestiment/events/detail/${id(eventId)}/approve`),
    rejectEvent: (eventId: string) => post<CityEvent>(`/api/advestiment/events/detail/${id(eventId)}/reject`),

    /** All-India festival finder: GPT-OSS-20B agent reading Drik Panchang, for the current and next two months. */
    finderStatus: () => get<FestivalFinderStatus>("/api/advestiment/festival-finder/status"),
    startFinder: () => post<FestivalFinderStatus>("/api/advestiment/festival-finder/start"),

    /** Poster agent: posters for approved festivals of this month and the next two that have none. */
    posterScanStatus: () => get<PosterScanStatus>("/api/advestiment/posters/scan/status"),
    startPosterScan: () => post<PosterScanStatus>("/api/advestiment/posters/scan"),

    posterStatus: (eventId: string) =>
      get<PosterAgentStatus>(`/api/advestiment/events/detail/${id(eventId)}/poster-status`),
    /** Stop the poster agent for a festival: WhatsApp only from now on, its research and error cleared. */
    stopPosterAgent: (eventId: string) =>
      post<PosterAgentStatus>(`/api/advestiment/events/detail/${id(eventId)}/poster-stop`),
    restartPosterAgent: (eventId: string) =>
      post<PosterAgentStatus>(`/api/advestiment/events/detail/${id(eventId)}/poster-agent`),
    generatePoster: (eventId: string, theme?: string) =>
      post<PosterInfo>(`/api/advestiment/events/detail/${id(eventId)}/generate-poster`, { theme }),

    /** Festival WhatsApp: switch cities on; their customers get the festival poster / message on its dates. */
    festivalWhatsApp: {
      status: () => get<FestivalWhatsAppStatus>("/api/marketing/festival-broadcast/status"),
      setCity: (city: string, active: boolean) =>
        put<{ active: Record<string, string> }>(`/api/marketing/festival-broadcast/regions/${encodeURIComponent(city)}`, { active }),
      submitPosterTemplate: () =>
        post<{ results: Record<string, { ok: boolean; already?: boolean; status?: string; error?: string | null }>; poster_template: FestivalWhatsAppStatus["poster_template"] }>(
          "/api/marketing/festival-broadcast/poster-template"),
    },

    /** Task-Seeding Agent: first-booking nudges (WhatsApp + optional Telugu call) to new customers. */
    seeding: {
      status: (days = 30) => get<SeedStatus>(`/api/marketing/task-seeding/status?days=${days}`),
      save: (body: Partial<SeedConfig>) => put<SeedConfig>("/api/marketing/task-seeding/settings", body),
      runNow: () => post<Record<string, unknown>>("/api/marketing/task-seeding/run-now"),
      contacts: (status = "all", q = "", offset = 0, limit = 50) =>
        get<SeedContactsPage>(`/api/marketing/task-seeding/contacts?status=${status}&q=${encodeURIComponent(q)}&offset=${offset}&limit=${limit}`),
      retryFailed: () => post<{ retrying: number }>("/api/marketing/task-seeding/retry-failed"),
      retry: (contactId: number) => post<SeedContact>(`/api/marketing/task-seeding/contacts/${contactId}/retry`),
      submitTemplate: (language?: string) =>
        post<{ results: Record<string, { ok: boolean; already: boolean; status?: string; error?: string | null; edited?: boolean }>; button_url: string; clicks_tracked: boolean; template: SeedTemplateView }>(
          `/api/marketing/task-seeding/template${language ? `?language=${language}` : ""}`),
      template: () => get<SeedTemplateView>("/api/marketing/task-seeding/template"),
      saveTemplate: (language: string, body: { body: string; footer: string; button: string }) =>
        put<SeedTemplateView>(`/api/marketing/task-seeding/template/${language}`, body),
      resetTemplate: (language: string) => del<SeedTemplateView>(`/api/marketing/task-seeding/template/${language}`),
      /** `region`: All-India (national festivals) or a city (its own festivals + the All-India ones). */
      festivals: (year: number, month: number, region?: string) =>
        get<SeedFestivalCalendar>(
          `/api/marketing/task-seeding/festivals?year=${year}&month=${month}${region ? `&region=${encodeURIComponent(region)}` : ""}`
        ),
      saveFestival: (eventId: string, body: { enabled: boolean; services: string[]; promo_code: string; hooks: Record<string, string>; send_from: string | null; send_until: string | null }) =>
        put<SeedFestivalDay>(`/api/marketing/task-seeding/festivals/${id(eventId)}`, body),
      addService: (body: { en: string; te?: string; hi?: string; category: string }) =>
        post<SeedService>("/api/marketing/task-seeding/services", body),
      deleteService: (key: string) => del<{ ok: boolean }>(`/api/marketing/task-seeding/services/${encodeURIComponent(key)}`),
      resetFestival: (eventId: string) => del<{ ok: boolean }>(`/api/marketing/task-seeding/festivals/${id(eventId)}`),
      optOut: (phone: string, note?: string) => post<{ ok: boolean }>("/api/marketing/task-seeding/opt-outs", { phone, note }),
    },

    /** In-App Pop-up Notifications: planned per city / area / users, sent through ExtraHand's notification API. */
    popups: {
      list: (city: string, year: number, month: number) =>
        get<AdPopup[]>(`/api/advestiment/popups?city=${encodeURIComponent(city)}&year=${year}&month=${month}`),
      history: () => get<AdPopupHistory>("/api/advestiment/popups/history"),
      create: (body: AdPopupBody) => post<AdPopup>("/api/advestiment/popups", body),
      update: (popupId: number, body: Partial<Pick<AdPopup, "date" | "send_time" | "title" | "message" | "target" | "area" | "work_area">>) =>
        put<AdPopup>(`/api/advestiment/popups/${popupId}`, body),
      remove: (popupId: number) => del<{ ok: boolean }>(`/api/advestiment/popups/${popupId}`),
      send: (popupId: number) => post<AdPopup>(`/api/advestiment/popups/${popupId}/send`),
      sendNow: (body: AdPopupBody) => post<AdPopup>("/api/advestiment/popups/send-now", body),
      settings: () => get<AdPopupSettings>("/api/advestiment/popups/settings"),
      saveSettings: (mode: "test" | "live") => put<AdPopupSettings>("/api/advestiment/popups/settings", { mode }),
      taskAlerts: () => get<AdTaskAlertSettings>("/api/advestiment/popups/task-alerts"),
      saveTaskAlerts: (body: { active?: boolean; max_helpers?: number }) =>
        put<AdTaskAlertSettings>("/api/advestiment/popups/task-alerts", body),
      taskAlertTemplate: () => get<AdTaskAlertTemplate>("/api/advestiment/popups/task-alerts/template"),
      saveTaskAlertTemplate: (body: { title: string; message: string }) =>
        put<AdTaskAlertTemplate>("/api/advestiment/popups/task-alerts/template", body),
      resetTaskAlertTemplate: () => del<AdTaskAlertTemplate>("/api/advestiment/popups/task-alerts/template"),
      templates: () => get<AdPopupTemplate[]>("/api/advestiment/popups/templates"),
      createTemplate: (body: AdPopupTemplateBody) => post<AdPopupTemplate>("/api/advestiment/popups/templates", body),
      updateTemplate: (id: number, body: AdPopupTemplateBody) => put<AdPopupTemplate>(`/api/advestiment/popups/templates/${id}`, body),
      removeTemplate: (id: number) => del<{ ok: boolean }>(`/api/advestiment/popups/templates/${id}`),
      reactivateTemplate: (id: number) => post<AdPopupTemplate>(`/api/advestiment/popups/templates/${id}/reactivate`),
      weekend: () => get<AdWeekendPopups>("/api/advestiment/popups/templates/weekend"),
      weekendPlan: (year: number, month: number) => get<AdWeekendPlan>(`/api/advestiment/popups/templates/plan?year=${year}&month=${month}`),
      saveWeekendDay: (date: string, body: AdWeekendPlanBody) => put<AdWeekendDay>(`/api/advestiment/popups/templates/plan/${date}`, body),
      saveWeekend: (active: boolean) => put<AdWeekendPopups>("/api/advestiment/popups/templates/weekend", { active }),
      cities: () => get<AdPopupCities>("/api/advestiment/popups/cities"),
      switchCity: (city: string, on: boolean) => put<AdPopupCities>("/api/advestiment/popups/cities", { city, on }),
      helperAssigned: () => get<AdAssignPopup>("/api/advestiment/popups/helper-assigned"),
      saveHelperAssigned: (active: boolean) => put<AdAssignPopup>("/api/advestiment/popups/helper-assigned", { active }),
      saveHelperAssignedTemplate: (body: { title: string; message: string }) =>
        put<AdAssignPopup>("/api/advestiment/popups/helper-assigned/template", body),
      resetHelperAssignedTemplate: () => del<AdAssignPopup>("/api/advestiment/popups/helper-assigned/template"),
      search: (q: { audience: AdPopupAudience; search?: string; city?: string; area?: string; work_area?: string; page?: number; limit?: number }) =>
        get<AdRecipientPage>(`/api/advestiment/popups/recipients?${new URLSearchParams(
          Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)])).toString()}`),
      reach: (q: { audience: AdPopupAudience; target: AdPopupTarget; city?: string; area?: string; work_area?: string }) =>
        get<{ total: number | null; error?: string }>(`/api/advestiment/popups/reach?${new URLSearchParams(
          Object.entries(q).filter(([, v]) => v).map(([k, v]) => [k, String(v)])).toString()}`),
    },
  };
}
