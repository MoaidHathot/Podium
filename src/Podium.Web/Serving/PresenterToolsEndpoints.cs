using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Net.Http.Headers;
using Podium.Core.Abstractions;
using Podium.Core.Models;
using Podium.Core.Services;
using Podium.Core.Security;
using Podium.Web.Security;
using QRCoder;

namespace Podium.Web.Serving;

/// <summary>
/// Podium-generated presenter tooling (never author code, so always served from the main origin):
///   /d/{slug}/qr.svg      QR code of the deck URL (same access rules as the deck); join / remote / talk / resource QRs
///   /d/{slug}/remote      phone remote for presenters (owner / Present grantees)
///   /d/{slug}/notes.json  speaker notes per slide, presenters only; the audience's site variant has them stripped
///   /d/{slug}/join.json   the join screen's content (code for presenters; title, speaker, resources for everyone)
///   /d/{slug}/slides.jpg  all slides tiled into one image (+ /slides.json geometry); follows the site's visibility
///   /d/{slug}/_podium/previews/{n}.jpg  one slide at 960 px for the remote's current/next view; presenters only
///   /j, /j/{code}         the room types a code / follows a join link; /j/placeholder.png for designed slides (and .svg)
/// </summary>
public static class PresenterToolsEndpoints
{
    /// <summary>Process-wide ceiling on join-code resolutions: 2000 per minute on top of 300 per address.</summary>
    private static readonly System.Threading.RateLimiting.SlidingWindowRateLimiter JoinCeiling = new(new System.Threading.RateLimiting.SlidingWindowRateLimiterOptions
    {
        PermitLimit = 2000,
        Window = TimeSpan.FromMinutes(1),
        SegmentsPerWindow = 6,
        QueueLimit = 0,
    });

    public static IEndpointRouteBuilder MapPresenterTools(this IEndpointRouteBuilder app)
    {
        // QR of the deck URL (same access rules as the deck). With ?join=1 presenters get a QR of the session's short join
        // URL; before going live, of the page where the room types a code, so the join screen looks the same in a
        // rehearsal. With ?remote=1 presenters get a QR of the phone remote (the phone still signs in; the QR only saves
        // the typing). ?talk=1 is the talk's public page and ?resource=N the deck's Nth resource (join screen extras).
        app.MapGet("/d/{slug}/qr.svg", async (string slug, [FromQuery] string? join, [FromQuery] string? remote, [FromQuery] string? talk, [FromQuery] int? resource, HttpContext http, DeckAccessService access, CallerResolver callers, SessionService sessions, JoinInfoService joinInfo, Microsoft.Extensions.Options.IOptions<Configuration.PodiumOptions> options, CancellationToken ct) =>
        {
            var caller = callers.Resolve(http.User);
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Deck is null || result.Decision != AccessDecision.Allow) return Results.NotFound();
            // Always the public hostname: audience phones must not be sent to the platform FQDN.
            var url = $"{options.Value.PublicBaseUrl.ToString().TrimEnd('/')}/d/{slug}/";
            var presenterOnly = join is "1" or "true" || remote is "1" or "true";
            if (join is "1" or "true")
            {
                if (!result.CanPresent) return Results.NotFound();
                var live = await sessions.GetLiveAsync(slug, ct);
                url = live?.JoinCode is { } code ? SessionService.JoinUrl(options.Value.PublicBaseUrl, code) : joinInfo.GenericJoinUrl;
            }
            else if (remote is "1" or "true")
            {
                if (!result.CanPresent) return Results.NotFound();
                url = $"{options.Value.PublicBaseUrl.ToString().TrimEnd('/')}/d/{slug}/remote";
            }
            else if (talk is "1" or "true")
            {
                if (await joinInfo.TalkPageUrlAsync(result.Deck, ct) is not { } page) return Results.NotFound();
                url = page;
            }
            else if (resource is { } n)
            {
                var resources = await joinInfo.ResourcesAsync(result.Deck, ct);
                if (n < 1 || n > resources.Count) return Results.NotFound();
                url = resources[n - 1].Url;
            }
            http.Response.Headers[HeaderNames.CacheControl] = presenterOnly ? "private, no-store" : "private, max-age=3600";
            return Results.Content(QrSvg(url), "image/svg+xml; charset=utf-8");
        }).RequireRateLimiting("probe");

        // Join info for the join screen, the deck's join placeholders and the room's Links sheet. Presenters get the
        // code; viewers what may be handed to the room. Not rate limited: a whole room behind one address loads it at
        // once (the talk and speaker lookups behind it are cached).
        app.MapGet("/d/{slug}/join.json", async (string slug, HttpContext http, DeckAccessService access, CallerResolver callers, JoinInfoService joinInfo, CancellationToken ct) =>
        {
            var caller = callers.Resolve(http.User);
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Deck is null || result.Decision != AccessDecision.Allow) return Results.NotFound();
            http.Response.Headers[HeaderNames.CacheControl] = "private, no-store";
            return Results.Ok(await joinInfo.PayloadAsync(result.Deck, result.CanPresent, ct));
        });

        // The page behind the generic join QR: the room types the code shown on the screen. ?code= jumps straight in.
        app.MapGet("/j", (HttpContext http, [FromQuery] string? code) =>
        {
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            if (SessionService.NormalizeJoinCode(code) is { } c) return Results.Redirect($"/j/{SessionService.FormatJoinCode(c)}");
            return Results.Content(JoinCodePage(retry: !string.IsNullOrWhiteSpace(code)), "text/html; charset=utf-8");
        }).RequireRateLimiting("join");

        // Podium's placeholder QR for slides you design yourself (PowerPoint, PDF): the builder finds it on the rendered
        // page and the viewer covers it with the live join QR. On its own it leads to the "type the code" page.
        app.MapGet("/j/placeholder.svg", (HttpContext http, JoinInfoService joinInfo) =>
        {
            http.Response.Headers[HeaderNames.CacheControl] = "public, max-age=86400";
            return Results.Content(QrSvg(joinInfo.PlaceholderUrl), "image/svg+xml; charset=utf-8");
        });
        app.MapGet("/j/placeholder.png", (HttpContext http, JoinInfoService joinInfo) =>
        {
            using var generator = new QRCodeGenerator();
            using var data = generator.CreateQrCode(joinInfo.PlaceholderUrl, QRCodeGenerator.ECCLevel.M);
            http.Response.Headers[HeaderNames.CacheControl] = "public, max-age=86400";
            http.Response.Headers.ContentDisposition = "inline; filename=\"podium-join-qr.png\"";
            return Results.Bytes(new PngByteQRCode(data).GetGraphic(24, drawQuietZones: true), "image/png");
        });

        // One tap from the phone's home screen: the remote of the deck that is live right now, else of the deck most
        // recently presented by this person, else the library. Owner only (it looks across every deck).
        app.MapGet("/remote", async (HttpContext http, CallerResolver callers, ISessionStore sessionStore, IDeckStore decks, IViewHistoryStore views, CancellationToken ct) =>
        {
            var caller = callers.Resolve(http.User);
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            var live = (await sessionStore.ListLiveAsync(ct)).OrderByDescending(s => s.StartedAt).FirstOrDefault();
            if (live is not null) return Results.Redirect($"/d/{live.DeckSlug}/remote");
            if (caller.Principal is not null)
            {
                foreach (var v in (await views.RecentForPrincipalAsync(caller.Principal, 100, ct)).Where(v => v.Artifact == ArtifactKind.Site).OrderByDescending(v => v.At))
                {
                    var deck = await decks.GetAsync(v.DeckSlug, ct);
                    if (deck is { Archived: false, CurrentBuildId: not null } && deck.Kind is DeckKind.Slidev or DeckKind.Presenterm or DeckKind.PowerPoint or DeckKind.Pdf)
                        return Results.Redirect($"/d/{deck.Slug}/remote");
                }
            }
            return Results.Redirect("/?remote=none");
        }).RequireAuthorization(PodiumClaims.OwnerPolicy);

        // The room types this: slides.example/j/ABC-123. Valid only while the session is live; afterwards (and for
        // codes that never existed) the same "ended" page, so nothing is learned from a guess. Besides the per-address
        // limit, a process-wide ceiling keeps a distributed guessing attempt from turning into a code search.
        app.MapGet("/j/{code}", async (string code, HttpContext http, SessionService sessions, CancellationToken ct) =>
        {
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            using var lease = JoinCeiling.AttemptAcquire();
            if (!lease.IsAcquired)
            {
                http.Response.Headers.RetryAfter = "30";
                return Results.StatusCode(StatusCodes.Status429TooManyRequests);
            }
            var live = await sessions.FindLiveByJoinCodeAsync(code, ct);
            if (live?.LinkId is null)
            {
                http.Response.StatusCode = StatusCodes.Status404NotFound;
                return Results.Content(JoinEndedPage(), "text/html; charset=utf-8");
            }
            return Results.Redirect($"/d/{live.DeckSlug}/?share={Uri.EscapeDataString(live.LinkId)}");
        }).RequireRateLimiting("join");

        // Live-session state for presenter tooling (the remote's countdown, join code, Go live / End controls).
        app.MapGet("/d/{slug}/session.json", async (string slug, HttpContext http, DeckAccessService access, CallerResolver callers, SessionService sessions, Microsoft.Extensions.Options.IOptions<Configuration.PodiumOptions> options, CancellationToken ct) =>
        {
            var caller = callers.Resolve(http.User);
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Deck is null || result.Decision != AccessDecision.Allow || !result.CanPresent) return Results.NotFound();
            http.Response.Headers[HeaderNames.CacheControl] = "private, no-store";
            var live = await sessions.GetLiveAsync(slug, ct);
            return Results.Ok(new
            {
                live = live is not null,
                id = live?.Id,
                startedAt = live?.StartedAt,
                clockStartedAt = live?.ClockStartedAt,
                plannedMinutes = live?.PlannedMinutes,
                holdDeploys = live?.HoldDeploys,
                joinCode = live?.JoinCode is { } jc ? SessionService.FormatJoinCode(jc) : null,
                joinUrl = live?.JoinCode is { } jc2 ? SessionService.JoinUrl(options.Value.PublicBaseUrl, jc2) : null,
                isOwner = caller.IsOwner,
                serverTime = DateTimeOffset.UtcNow,
            });
        }).RequireRateLimiting("probe");

        app.MapGet("/d/{slug}/remote", async (string slug, HttpContext http, DeckAccessService access, CallerResolver callers, CancellationToken ct) =>
        {
            var caller = callers.Resolve(http.User);
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Deck is null) return Results.NotFound();
            if (result.Decision == AccessDecision.RequireLogin) return Results.Redirect("/login?returnUrl=" + Uri.EscapeDataString(http.Request.Path));
            if (result.Decision != AccessDecision.Allow || !result.CanPresent) return Results.NotFound();
            // Every kind Podium can drive: Slidev (addon), presenterm (adapter), PowerPoint/PDF (pages viewer). Static
            // HTML decks and GitPitch have nothing the remote could move.
            if (result.Deck.Kind is not (DeckKind.Slidev or DeckKind.Presenterm or DeckKind.PowerPoint or DeckKind.Pdf)) return Results.NotFound();
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            return Results.Content(RemotePage(result.Deck, caller.IsOwner), "text/html; charset=utf-8");
        });

        // Speaker notes: the one artifact that must never reach a viewer. Owner / Present grantees only, main origin
        // only (ExternalHostMiddleware bounces the path), never cached by shared caches.
        app.MapGet("/d/{slug}/notes.json", async (string slug, HttpContext http, DeckAccessService access, IArtifactStore artifacts, CallerResolver callers, CancellationToken ct) =>
        {
            var caller = callers.Resolve(http.User);
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Deck is null || result.Decision != AccessDecision.Allow || !result.CanPresent) return Results.NotFound();
            if (result.Deck.CurrentBuildId is null || !result.Deck.CurrentHasNotes) return Results.NotFound();
            var file = await artifacts.OpenArtifactAsync(slug, result.Deck.CurrentBuildId, ArtifactKind.Notes, ct);
            if (file is null) return Results.NotFound();
            http.Response.Headers[HeaderNames.CacheControl] = "private, no-store";
            http.Response.Headers[HeaderNames.XContentTypeOptions] = "nosniff";
            return Results.Stream(file.Content, "application/json; charset=utf-8");
        }).RequireRateLimiting("probe");

        // Passcode-protected share links: a tiny interstitial. GET renders the form; POST verifies, admits (signed
        // cookie) and continues to the deck. Rate limited per IP like login, and the passcode never appears in a URL.
        app.MapGet("/d/{slug}/unlock", async (string slug, [FromQuery] string? share, [FromQuery] string? next, HttpContext http, DeckAccessService access, IShareLinkStore links, IAntiforgery antiforgery, CancellationToken ct) =>
        {
            if (!Podium.Core.Slug.IsValid(slug) || string.IsNullOrEmpty(share) || share.Length > 64) return Results.NotFound();
            var deck = await access.GetDeckAsync(slug, ct);
            var link = await links.GetAsync(share, ct);
            if (deck is null || link is null || link.DeckSlug != slug || link.Revoked || link.PasscodeHash is null) return Results.NotFound();
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            return Results.Content(UnlockPage(deck, share, SafeNext(next, slug), wrong: false, antiforgery.GetAndStoreTokens(http)), "text/html; charset=utf-8");
        }).RequireRateLimiting("auth");

        app.MapPost("/d/{slug}/unlock", async (string slug, HttpContext http, DeckAccessService access, IAntiforgery antiforgery, CancellationToken ct) =>
        {
            if (!Podium.Core.Slug.IsValid(slug)) return Results.NotFound();
            if (!await antiforgery.IsRequestValidAsync(http)) return Results.BadRequest();
            var form = await http.Request.ReadFormAsync(ct);
            var share = form["share"].ToString();
            var passcode = form["passcode"].ToString();
            var next = SafeNext(form["next"].ToString(), slug);
            if (string.IsNullOrEmpty(share) || share.Length > 64) return Results.NotFound();
            if (await access.AdmitWithPasscodeAsync(http, slug, share, passcode, ct)) return Results.Redirect(next);
            var deck = await access.GetDeckAsync(slug, ct);
            if (deck is null) return Results.NotFound();
            http.Response.StatusCode = StatusCodes.Status401Unauthorized;
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            return Results.Content(UnlockPage(deck, share, next, wrong: true, antiforgery.GetAndStoreTokens(http)), "text/html; charset=utf-8");
        }).RequireRateLimiting("auth");

        // Access requests. A signed-in visitor who cannot open a deck lands here. The page looks exactly the same
        // whether the deck exists or not, so it never reveals which slugs are real; a request is only stored for a
        // real Shared/Private deck the caller lacks access to.
        app.MapGet("/d/{slug}/request-access", async (string slug, HttpContext http, DeckAccessService access, CallerResolver callers, IAccessRequestStore requests, IAntiforgery antiforgery, CancellationToken ct) =>
        {
            if (!Podium.Core.Slug.IsValid(slug)) return Results.NotFound();
            var caller = callers.Resolve(http.User);
            if (!caller.IsAuthenticated) return Results.Redirect("/login?returnUrl=" + Uri.EscapeDataString(http.Request.Path));
            if (caller.IsOwner) return Results.Redirect($"/decks/{slug}");
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Decision == AccessDecision.Allow) return Results.Redirect($"/d/{slug}/");
            var existing = await requests.GetAsync(slug, caller.Principal!, ct);
            http.Response.Headers[HeaderNames.CacheControl] = "no-store";
            return Results.Content(RequestAccessPage(slug, caller, existing?.Status, antiforgery.GetAndStoreTokens(http)), "text/html; charset=utf-8");
        }).RequireRateLimiting("auth");

        app.MapPost("/d/{slug}/request-access", async (string slug, HttpContext http, DeckAccessService access, CallerResolver callers, IAccessRequestStore requests, IAntiforgery antiforgery, CancellationToken ct) =>
        {
            if (!Podium.Core.Slug.IsValid(slug)) return Results.NotFound();
            var caller = callers.Resolve(http.User);
            if (!caller.IsAuthenticated || caller.IsOwner) return Results.Forbid();
            if (!await antiforgery.IsRequestValidAsync(http)) return Results.BadRequest();
            var form = await http.Request.ReadFormAsync(ct);
            var message = form["message"].ToString().Trim();
            if (message.Length > 500) message = message[..500];
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            // Store only when there is something to grant; otherwise behave identically (constant response).
            if (result.Deck is { Archived: false } deck && result.Decision != AccessDecision.Allow && deck.Visibility is Visibility.Shared or Visibility.Private)
            {
                var existing = await requests.GetAsync(slug, caller.Principal!, ct);
                if (existing is null || existing.Status != AccessRequestStatus.Pending)
                    await requests.UpsertAsync(new AccessRequest { DeckSlug = slug, Principal = caller.Principal!, DisplayName = caller.DisplayName, Message = string.IsNullOrEmpty(message) ? null : message }, ct);
            }
            return Results.Redirect($"/d/{slug}/request-access?sent=1");
        }).RequireRateLimiting("auth");

        app.MapGet("/d/{slug}/slides.jpg", (string slug, HttpContext http, DeckAccessService access, IArtifactStore artifacts, CallerResolver callers, CancellationToken ct)
            => ServeSheet(slug, ArtifactKind.SlideSheet, "image/jpeg", http, access, artifacts, callers, ct)).RequireRateLimiting("probe");
        app.MapGet("/d/{slug}/slides.json", (string slug, HttpContext http, DeckAccessService access, IArtifactStore artifacts, CallerResolver callers, CancellationToken ct)
            => ServeSheet(slug, ArtifactKind.SlideSheetMeta, "application/json; charset=utf-8", http, access, artifacts, callers, ct)).RequireRateLimiting("probe");

        // Per-slide previews (builder: previews/NNN.jpg next to the slide sheet, announced as previewWidth in slides.json)
        // for the remote's large current/next view. Presenters only, like the remote. No rate limit, like the deck
        // thumbnail: paging through the go-to grid legitimately fetches a burst of them.
        app.MapGet("/d/{slug}/_podium/previews/{page:int}.jpg", async (string slug, int page, HttpContext http, DeckAccessService access, IArtifactStore artifacts, CallerResolver callers, CancellationToken ct) =>
        {
            if (page is < 1 or > 999) return Results.NotFound();
            var caller = callers.Resolve(http.User);
            var result = await access.EvaluateAsync(http, slug, ArtifactKind.Site, caller, ct);
            if (result.Deck is null || result.Decision != AccessDecision.Allow || !result.CanPresent || result.Deck.CurrentBuildId is null) return Results.NotFound();
            var file = await artifacts.OpenSiteFileAsync(slug, result.Deck.CurrentBuildId, $"{page:000}.jpg", ct, variant: "previews");
            if (file is null) return Results.NotFound();
            // The remote appends ?v=<buildId>, so a day of private caching is safe.
            http.Response.Headers[HeaderNames.CacheControl] = "private, max-age=86400";
            http.Response.Headers[HeaderNames.XContentTypeOptions] = "nosniff";
            http.Response.Headers["X-Podium-Build"] = result.Deck.CurrentBuildId;
            return Results.Stream(file.Content, "image/jpeg", lastModified: file.LastModified,
                entityTag: file.ETag is null ? null : new EntityTagHeaderValue(DeckServingEndpoints.QuoteEtag(file.ETag)));
        });
        return app;
    }

    /// <summary>The slide sheet shows slide content, so it follows the site's visibility (like the thumbnail).</summary>
    private static async Task<IResult> ServeSheet(string slug, ArtifactKind kind, string contentType, HttpContext http, DeckAccessService access, IArtifactStore artifacts, CallerResolver callers, CancellationToken ct)
    {
        var caller = callers.Resolve(http.User);
        var result = await access.EvaluateAsync(http, slug, ArtifactKind.Thumbnail, caller, ct);
        if (result.Deck is null || result.Decision != AccessDecision.Allow || result.Deck.CurrentBuildId is null || !result.Deck.CurrentHasSlideSheet) return Results.NotFound();
        var file = await artifacts.OpenArtifactAsync(slug, result.Deck.CurrentBuildId, kind, ct);
        if (file is null) return Results.NotFound();
        http.Response.Headers[HeaderNames.CacheControl] = "private, max-age=86400";
        http.Response.Headers[HeaderNames.XContentTypeOptions] = "nosniff";
        http.Response.Headers["X-Podium-Build"] = result.Deck.CurrentBuildId;
        return Results.Stream(file.Content, contentType, lastModified: file.LastModified,
            entityTag: file.ETag is null ? null : new EntityTagHeaderValue(DeckServingEndpoints.QuoteEtag(file.ETag)));
    }

    private static string QrSvg(string url)
    {
        using var generator = new QRCodeGenerator();
        using var data = generator.CreateQrCode(url, QRCodeGenerator.ECCLevel.M);
        return new SvgQRCode(data).GetGraphic(8, "#0b0d12", "#ffffff", drawQuietZones: true);
    }

    private static string JoinCodePage(bool retry) => $$"""
        <!doctype html>
        <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
        <title>Join a talk</title><link rel="stylesheet" href="/css/podium.css"></head>
        <body class="centered"><main class="card" style="max-width:24rem; margin:10vh auto; padding:1.5rem">
        <h1 style="font-size:1.2rem; margin:0 0 .4rem">Join the talk</h1>
        <p class="muted" style="margin:0 0 1rem">Type the code shown on the screen. It works while the talk is live.</p>
        {{(retry ? "<p class=\"error\" role=\"alert\">That is not a code. It looks like ABC-123.</p>" : "")}}
        <form method="get" action="/j">
          <label for="code" class="faint">Code</label>
          <input class="input" id="code" name="code" required maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" autofocus placeholder="ABC-123" style="width:100%; margin:.3rem 0 .8rem; font-family:ui-monospace,Consolas,monospace; font-size:1.4rem; letter-spacing:.15em; text-transform:uppercase">
          <button class="btn btn-primary" type="submit">Join</button>
        </form></main></body></html>
        """;

    private static string JoinEndedPage() => """
        <!doctype html>
        <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
        <title>Session ended</title><link rel="stylesheet" href="/css/podium.css"></head>
        <body class="centered"><main class="card" style="max-width:26rem; margin:10vh auto; padding:1.5rem">
        <h1 style="font-size:1.2rem; margin:0 0 .4rem">This session is not live</h1>
        <p class="muted" style="margin:0">The code has expired or was typed wrong. Codes work only while the presenter is live; check the slide or ask for the current code.</p>
        </main></body></html>
        """;

    /// <summary>Only same-deck paths may be the continuation target (no open redirects).</summary>
    private static string SafeNext(string? next, string slug)
        => !string.IsNullOrEmpty(next) && next.StartsWith($"/d/{slug}", StringComparison.Ordinal) && !next.StartsWith("//", StringComparison.Ordinal) && !next.Contains('\\') && next.Length < 2000 ? next : $"/d/{slug}/";

    private static string UnlockPage(Deck deck, string share, string next, bool wrong, AntiforgeryTokenSet tokens)
    {
        var title = System.Net.WebUtility.HtmlEncode(deck.Title);
        var antiforgery = $"<input type=\"hidden\" name=\"{tokens.FormFieldName}\" value=\"{System.Net.WebUtility.HtmlEncode(tokens.RequestToken)}\">";
        return $$"""
            <!doctype html>
            <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
            <title>Passcode · {{title}}</title><link rel="stylesheet" href="/css/podium.css"></head>
            <body class="centered"><main class="card" style="max-width:26rem; margin:10vh auto; padding:1.5rem">
            <h1 style="font-size:1.2rem; margin:0 0 .4rem">{{title}}</h1>
            <p class="muted" style="margin:0 0 1rem">This link is protected with a passcode.</p>
            {{(wrong ? "<p class=\"error\" role=\"alert\">That passcode is not right.</p>" : "")}}
            <form method="post" action="/d/{{deck.Slug}}/unlock">
              <input type="hidden" name="share" value="{{System.Net.WebUtility.HtmlEncode(share)}}">
              <input type="hidden" name="next" value="{{System.Net.WebUtility.HtmlEncode(next)}}">
              {{antiforgery}}
              <label for="passcode" class="faint">Passcode</label>
              <input class="input" id="passcode" name="passcode" type="password" autocomplete="one-time-code" autofocus required maxlength="200" style="width:100%; margin:.3rem 0 .8rem">
              <button class="btn btn-primary" type="submit">Open deck</button>
            </form></main></body></html>
            """;
    }

    private static string RequestAccessPage(string slug, Caller caller, AccessRequestStatus? status, AntiforgeryTokenSet tokens)
    {
        var who = System.Net.WebUtility.HtmlEncode(caller.DisplayName ?? caller.Principal ?? "");
        var antiforgery = $"<input type=\"hidden\" name=\"{tokens.FormFieldName}\" value=\"{System.Net.WebUtility.HtmlEncode(tokens.RequestToken)}\">";
        var body = status switch
        {
            AccessRequestStatus.Pending => "<p class=\"muted\">Your request is waiting for the owner. You will be able to open the deck once it is approved.</p>",
            AccessRequestStatus.Declined => "<p class=\"muted\">Your request was declined.</p>",
            AccessRequestStatus.Granted => "<p class=\"muted\">Access was granted; <a href=\"/d/" + slug + "/\">open the deck</a>.</p>",
            _ => $$"""
                <p class="muted">If this deck exists and is shared on request, the owner will see who asked.</p>
                <form method="post" action="/d/{{slug}}/request-access">
                  {{antiforgery}}
                  <label for="message" class="faint">Message (optional)</label>
                  <textarea class="input" id="message" name="message" rows="3" maxlength="500" style="width:100%; margin:.3rem 0 .8rem" placeholder="Hi, I attended your talk at ..."></textarea>
                  <button class="btn btn-primary" type="submit">Request access</button>
                </form>
                """,
        };
        return $$"""
            <!doctype html>
            <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
            <title>Not available</title><link rel="stylesheet" href="/css/podium.css"></head>
            <body class="centered"><main class="card" style="max-width:28rem; margin:10vh auto; padding:1.5rem">
            <h1 style="font-size:1.2rem; margin:0 0 .4rem">This deck is not available to you</h1>
            <p class="faint" style="margin:0 0 1rem">Signed in as {{who}}.</p>
            {{body}}
            <p style="margin-top:1rem"><a href="/shared">Decks shared with me</a></p>
            </main></body></html>
            """;
    }

    private static string RemotePage(Deck deck, bool isOwner)
    {
        var title = System.Net.WebUtility.HtmlEncode(deck.Title);
        var slug = deck.Slug;
        var hasNotes = deck.CurrentHasNotes ? "1" : "0";
        var hasSheet = deck.CurrentHasSlideSheet ? "1" : "0";
        var owner = isOwner ? "1" : "0";
        var kind = deck.Kind.ToString().ToLowerInvariant();
        return $$"""
            <!doctype html>
            <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
            <meta name="theme-color" content="#0b0d12"><title>Remote · {{title}}</title>
            <link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/icons/icon-192.png">
            <meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
            <link rel="stylesheet" href="/css/remote.css">
            </head><body data-slug="{{slug}}" data-has-notes="{{hasNotes}}" data-has-sheet="{{hasSheet}}" data-build="{{deck.CurrentBuildId}}" data-owner="{{owner}}" data-total="{{deck.CurrentSlideCount}}" data-kind="{{kind}}" data-title="{{title}}">
            <header>
              <a class="back" href="/" aria-label="Library" title="Library">‹</a>
              <div class="title">{{title}}</div>
              <div class="status"><span class="presence" id="presence" title="People watching"></span><span class="conn" id="conn" aria-live="polite">connecting…</span></div>
            </header>
            <main>
              <section class="session" id="session" hidden></section>
              <section class="stage" id="stage" aria-label="Slides" data-layout="next">
                <div class="stage-bar">
                  <div class="stage-counter"><span id="page">–</span><span class="of"> / <span id="total">–</span></span><span class="clicks" id="clicks"></span></div>
                  <div class="layout-switch" id="layout-switch" role="group" aria-label="Larger slide">
                    <button type="button" data-layout="current" aria-pressed="false" title="Current slide large (V switches)">Current</button>
                    <button type="button" data-layout="both" aria-pressed="false" title="Both the same size (V switches)">Both</button>
                    <button type="button" data-layout="next" aria-pressed="true" title="Next slide large (V switches)">Next</button>
                  </div>
                </div>
                <div class="stage-current" id="stage-current">
                  <div class="thumb" id="thumb-current" hidden></div>
                  <div class="laser-dot" id="laser-dot" hidden></div>
                  <div class="laser-hint" id="laser-hint" hidden>Drag to point</div>
                </div>
                <div class="stage-next" id="stage-next" role="img" aria-label="Next slide">
                  <div class="thumb" id="thumb-next" hidden></div>
                  <span class="next-label" id="next-label">Next</span>
                  <span class="next-clicks" id="next-clicks" hidden></span>
                </div>
              </section>
              <section class="notes" id="notes" hidden>
                <div class="notes-head"><span class="label">Notes</span><span class="notes-tools"><button class="tiny" id="notes-smaller" aria-label="Smaller text">A−</button><button class="tiny" id="notes-larger" aria-label="Larger text">A+</button></span></div>
                <div class="note-current" id="note-current"></div>
                <div class="note-next"><span class="label">Next</span> <span id="note-next-title"></span><div id="note-next"></div></div>
              </section>
              <div class="pad" id="pad">
                <button class="nav prev" id="prev" aria-label="Previous"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m15 5-7 7 7 7"/></svg></button>
                <button class="nav next" id="next" aria-label="Next"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m9 5 7 7-7 7"/></svg></button>
              </div>
              <div class="row tools">
                <button class="small" id="first" title="First slide">⇤ First</button>
                <button class="small" id="goto" hidden>⊞ Go to</button>
                <button class="small" id="laser" aria-pressed="false" title="Laser pointer: drag on the slide above">◉ Laser</button>
                <button class="small" id="black" aria-pressed="false">■ Black</button>
                <button class="small" id="message">💬 Message</button>
                <button class="small" id="join" aria-pressed="false" title="The join screen on the projector: QR, code and links (or your own join slide)">▦ Join</button>
                <button class="small" id="lock" title="Lock the controls (hold to unlock)">🔒 Lock</button>
              </div>
              <div class="row" id="timer-row">
                <button class="small" id="timer-toggle">▶ Timer</button>
                <button class="small" id="timer-reset" title="Reset">↺</button>
                <span class="timer-scope faint" id="timer-scope"></span>
                <span class="timer" id="timer">00:00</span>
              </div>
              <nav class="agenda" id="agenda" aria-label="Slides" hidden></nav>
              <section class="audience" id="audience" hidden aria-label="Audience">
                <div class="aud-head">
                  <strong>Audience</strong>
                  <span class="aud-totals" id="aud-totals"></span>
                  <span class="aud-actions">
                    <button class="small" id="aud-newpoll" title="Ask the room a question">＋ Poll</button>
                    <button class="small" id="aud-mute" aria-pressed="false" title="Silence reactions, questions and votes">🔇 Mute</button>
                  </span>
                </div>
                <div class="aud-poll" id="aud-poll" hidden></div>
                <details class="aud-history" id="aud-history" hidden><summary id="aud-history-summary">Earlier polls</summary><ul id="aud-history-list"></ul></details>
                <ul class="aud-questions" id="aud-questions"></ul>
              </section>
              <div class="hint" id="hint">Drives every open instance of this deck (audience view, projector). Keyboard: ← → Space, B black, G go to, Q join screen, L laser, T timer, V layout.</div>
            </main>
            <div class="locked" id="locked" hidden>
              <div class="locked-clock" id="locked-clock"></div>
              <div class="locked-pos" id="locked-pos"></div>
              <div class="locked-thumb" id="locked-thumb" hidden></div>
              <div class="locked-next" id="locked-next"></div>
              <button class="unlock" id="unlock" type="button">Hold to unlock</button>
            </div>
            <dialog id="goto-dialog"><div class="goto-head"><strong>Go to slide</strong><button class="small" id="goto-close">✕</button></div><div class="goto-grid" id="goto-grid"></div></dialog>
            <dialog id="message-dialog"><form method="dialog"><label>Message for the audience<input id="message-text" maxlength="300" placeholder="Demo in progress, back in a minute"></label><div class="row"><button class="small" value="show">Show</button><button class="small" value="clear">Clear</button><button class="small" value="cancel">Cancel</button></div></form></dialog>
            <dialog id="golive-dialog"><form method="dialog">
              <strong>Go live</strong>
              <p class="dialog-hint">Freezes the served version and gives the room a join code (no sign-in needed). The countdown starts with the talk: your first step forward, or closing the join screen. Ends by itself 15 minutes after the last presenter disconnects.</p>
              <label>Planned length (minutes)<input id="golive-minutes" type="number" min="1" max="600" inputmode="numeric" value="45"></label>
              <label class="check"><input type="checkbox" id="golive-clock"> Start the countdown now</label>
              <label class="check"><input type="checkbox" id="golive-freeze" checked> Freeze the deck while live</label>
              <label class="check"><input type="checkbox" id="golive-hold"> Hold Podium deployments while live</label>
              <label class="check"><input type="checkbox" id="golive-rehearsal"> This is a rehearsal</label>
              <div class="row"><button class="small primary" value="start">Go live</button><button class="small" value="cancel">Cancel</button></div>
            </form></dialog>
            <dialog id="plan-dialog"><form method="dialog"><label>Planned length (minutes)<input id="plan-minutes" type="number" min="1" max="600" inputmode="numeric"></label><div class="row"><button class="small primary" value="set">Update</button><button class="small" value="cancel">Cancel</button></div></form></dialog>
            <dialog id="poll-dialog"><form method="dialog" id="poll-form">
              <strong>New poll</strong>
              <p class="dialog-hint">The room votes on their phones; you decide when the results go on screen. One poll runs at a time.</p>
              <label>Question<input id="poll-question" maxlength="200" placeholder="Which editor do you use?" autocomplete="off"></label>
              <div class="row presets"><span class="faint">Presets:</span><button type="button" class="small" data-preset="yesno">Yes / No</button><button type="button" class="small" data-preset="scale">1 – 5</button><button type="button" class="small" data-preset="abcd">A B C D</button></div>
              <div id="poll-options" class="poll-options"></div>
              <label class="check"><input type="checkbox" id="poll-allow-change"> Voters may change their answer while voting is open</label>
              <div class="row"><button class="small primary" value="create">Start poll</button><button class="small" value="cancel">Cancel</button></div>
            </form></dialog>
            <script src="/js/remote.js"></script>
            </body></html>
            """;
    }
}
