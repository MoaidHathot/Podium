using System.Text.Json;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Options;
using Podium.Core.Abstractions;
using Podium.Core.Discovery;
using Podium.Core.Models;
using Podium.Core.Services;
using Podium.Web.Configuration;

namespace Podium.Web.Serving;

/// <summary>Where a deck's join QR goes when you design it yourself: a slide (and, on rendered pages, a box on it).</summary>
public sealed record JoinPlaceholder(int Slide, double X, double Y, double W, double H);

/// <summary>Join facts of one build: the slide the Join shortcut jumps to and the placeholder boxes found on rendered pages.</summary>
public sealed record JoinFacts(int? JoinSlide, IReadOnlyList<JoinPlaceholder> Placeholders)
{
    public static readonly JoinFacts None = new(null, []);
}

/// <summary>
/// Everything the join screen, the deck's join placeholders and the room's Links sheet show: the live join link (the
/// generic "enter the code" page before going live, so a rehearsal looks like the talk), the talk's title and speaker,
/// and the resources merged from abstract.md (## Resources), the event's submission file and .podium.yml. Presenters
/// get the code; viewers only get what is safe to hand the room (resources, talk page). Join-slide facts come from
/// the served build (notes.json for Slidev, slides.json for decks whose pages were scanned for Podium's placeholder QR).
/// </summary>
public sealed class JoinInfoService(IArtifactStore artifacts, ITalkStore talks, ISourceStore sources, SessionService sessions, IMemoryCache cache, IOptions<PodiumOptions> options)
{
    /// <summary>What the placeholder QR encodes: the generic join page, marked so the builder can tell it from any other QR.</summary>
    public const string PlaceholderFragment = "#podium";

    private string Base => options.Value.PublicBaseUrl.ToString().TrimEnd('/');
    /// <summary>The page where the room types a code (and where the placeholder QR leads outside a talk).</summary>
    public string GenericJoinUrl => $"{Base}/j";
    public string PlaceholderUrl => GenericJoinUrl + PlaceholderFragment;

    public async Task<object> PayloadAsync(Deck deck, bool canPresent, CancellationToken ct = default)
    {
        var live = await sessions.GetLiveAsync(deck.Slug, ct);
        var talk = deck.TalkId is { } tid ? await CachedTalkAsync(tid, ct) : null;
        var day = DateOnly.FromDateTime((live?.StartedAt ?? DateTimeOffset.UtcNow).UtcDateTime);
        var submission = talk is null ? null : MatchSubmission(talk, deck, day);
        var resources = deck.Join.Resources ? Resources(deck, talk, submission) : [];
        var slug = Uri.EscapeDataString(deck.Slug);
        var talkPage = deck.Join.TalkPage ? TalkPageUrl(talk) : null;
        object? speaker = null;
        if (deck.Join.Speaker && await CachedSpeakerAsync(deck.SourceId, ct) is { Name.Length: > 0 } sp)
        {
            var source = await sources.GetAsync(deck.SourceId, ct);
            speaker = new { name = sp.Name, tagline = sp.Tagline, photo = Pages.Talks.TalkLinks.PhotoUrl(sp.Photo, source) };
        }
        var title = live?.Title ?? (talk is not null && submission is not null ? submission.EffectiveTitle(talk) : null) ?? (talk is { Title.Length: > 0 } ? talk.Title : deck.Title);
        var resourceList = resources.Select((r, i) => new { title = r.Title, url = r.Url, note = r.Note, qr = $"/d/{slug}/qr.svg?resource={i + 1}" }).ToList();
        var talkPageInfo = talkPage is null ? null : new { url = talkPage, qr = $"/d/{slug}/qr.svg?talk=1" };
        var audience = live?.Audience ?? deck.Audience;
        if (!canPresent)
            return new { live = live is not null, title, speaker, resources = resourceList, talkPage = talkPageInfo };
        var facts = await FactsAsync(deck, ct);
        var url = live?.JoinCode is { } code ? SessionService.JoinUrl(options.Value.PublicBaseUrl, code) : GenericJoinUrl;
        return new
        {
            live = live is not null,
            sessionId = live?.Id,
            clockStartedAt = live?.ClockStartedAt,
            code = live?.JoinCode is { } c ? SessionService.FormatJoinCode(c) : null,
            url,
            qr = $"/d/{slug}/qr.svg?join=1&v={Uri.EscapeDataString(live?.Id ?? "idle")}",
            title,
            speaker,
            resources = resourceList,
            talkPage = talkPageInfo,
            // What the room can do once in, for the screen's one-line invitation.
            audience = new { reactions = audience.Reactions, questions = audience.Questions, polls = audience.Polls },
            joinSlide = facts.JoinSlide,
            placeholders = facts.Placeholders.Select(p => new { slide = p.Slide, x = p.X, y = p.Y, w = p.W, h = p.H }),
        };
    }

    /// <summary>The deck's resources: the talk's, then the deck's own (.podium.yml), then the event's; first URL wins.</summary>
    public IReadOnlyList<Resource> Resources(Deck deck, Talk? talk, Submission? submission)
        => ResourceList.Merge(ResourceList.Parse(talk?.Part("resources")?.Markdown), deck.Resources, ResourceList.Parse(submission?.Part("resources")?.Markdown));

    public async Task<IReadOnlyList<Resource>> ResourcesAsync(Deck deck, CancellationToken ct = default)
    {
        if (!deck.Join.Resources) return [];
        var talk = deck.TalkId is { } tid ? await CachedTalkAsync(tid, ct) : null;
        var live = await sessions.GetLiveAsync(deck.Slug, ct);
        var day = DateOnly.FromDateTime((live?.StartedAt ?? DateTimeOffset.UtcNow).UtcDateTime);
        return Resources(deck, talk, talk is null ? null : MatchSubmission(talk, deck, day));
    }

    /// <summary>The public page of the deck's talk (Public, not archived, not a draft), or null.</summary>
    public string? TalkPageUrl(Talk? talk) => talk is { Public: true, Archived: false } && talk.Status != "draft" ? $"{Base}/talks/{Uri.EscapeDataString(talk.Id)}" : null;

    public async Task<string?> TalkPageUrlAsync(Deck deck, CancellationToken ct = default)
        => deck.Join.TalkPage && deck.TalkId is { } tid ? TalkPageUrl(await CachedTalkAsync(tid, ct)) : null;

    /// <summary>
    /// The event this talk is being given at: a submission dated within a day, accepted (or already delivered or merely
    /// submitted), naming this deck or none in particular. The same rule that attaches recaps to events.
    /// </summary>
    public static Submission? MatchSubmission(Talk talk, Deck deck, DateOnly day)
        => talk.Submissions
            .Where(s => s.Date is { } d && s.DatePrecision == "day" && Math.Abs(d.DayNumber - day.DayNumber) <= 1)
            .Where(s => s.Status is "accepted" or "submitted" or "delivered")
            .Where(s => s.DeckSlug is null || s.DeckSlug == deck.Slug)
            .OrderBy(s => s.DeckSlug == deck.Slug ? 0 : 1)
            .ThenBy(s => Math.Abs(s.Date!.Value.DayNumber - day.DayNumber))
            .ThenBy(s => s.Status == "accepted" ? 0 : s.Status == "delivered" ? 1 : 2)
            .FirstOrDefault();

    /// <summary>Join facts of the served build, read once per build.</summary>
    public async Task<JoinFacts> FactsAsync(Deck deck, CancellationToken ct = default)
    {
        if (deck.CurrentBuildId is not { } build) return JoinFacts.None;
        return await cache.GetOrCreateAsync($"join-facts:{deck.Slug}:{build}", async e =>
        {
            e.AbsoluteExpirationRelativeToNow = TimeSpan.FromHours(6);
            e.Size = 1;
            int? slide = null;
            var boxes = new List<JoinPlaceholder>();
            // Slidev: the slide marked `podium: join` (or the first one carrying a QR placeholder), flagged by notes.mjs.
            if (deck.CurrentHasNotes && await artifacts.OpenArtifactAsync(deck.Slug, build, ArtifactKind.Notes, ct) is { } notes)
            {
                await using var s = notes.Content;
                try
                {
                    using var doc = await JsonDocument.ParseAsync(s, cancellationToken: ct);
                    if (doc.RootElement.ValueKind == JsonValueKind.Array)
                        foreach (var n in doc.RootElement.EnumerateArray())
                            if (n.ValueKind == JsonValueKind.Object && n.TryGetProperty("podium", out var p) && p.ValueKind == JsonValueKind.String && p.GetString() == "join"
                                && n.TryGetProperty("index", out var ix) && ix.ValueKind == JsonValueKind.Number && ix.TryGetInt32(out var i) && i >= 1) { slide = i; break; }
                }
                catch (JsonException) { /* builder output we cannot read: no join slide */ }
            }
            // Rendered pages (PowerPoint, PDF, presenterm): where the builder found Podium's placeholder QR.
            if (deck.CurrentHasSlideSheet && await artifacts.OpenArtifactAsync(deck.Slug, build, ArtifactKind.SlideSheetMeta, ct) is { } meta)
            {
                await using var s = meta.Content;
                try
                {
                    using var doc = await JsonDocument.ParseAsync(s, cancellationToken: ct);
                    if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("join", out var join) && join.ValueKind == JsonValueKind.Array)
                        foreach (var b in join.EnumerateArray().Take(20))
                            if (Box(b) is { } box) boxes.Add(box);
                }
                catch (JsonException) { /* no placeholders */ }
            }
            slide ??= boxes.Count > 0 ? boxes.Min(b => b.Slide) : null;
            return new JoinFacts(slide, boxes);
        }) ?? JoinFacts.None;
    }

    private static JoinPlaceholder? Box(JsonElement b)
    {
        if (b.ValueKind != JsonValueKind.Object) return null;
        double? Num(string k) => b.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out var d) && double.IsFinite(d) ? d : null;
        if (!b.TryGetProperty("slide", out var sv) || sv.ValueKind != JsonValueKind.Number || !sv.TryGetInt32(out var slide) || slide < 1) return null;
        if (Num("x") is not { } x || Num("y") is not { } y || Num("w") is not { } w || Num("h") is not { } h) return null;
        if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.001 || y + h > 1.001) return null;
        return new JoinPlaceholder(slide, Math.Round(x, 4), Math.Round(y, 4), Math.Round(w, 4), Math.Round(h, 4));
    }

    // A room of a few hundred phones opens the Links sheet within the same minute: talk and speaker are read once.
    private Task<Talk?> CachedTalkAsync(string id, CancellationToken ct)
        => cache.GetOrCreateAsync($"join-talk:{id}", e => { e.AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(30); e.Size = 1; return talks.GetAsync(id, ct); });

    private Task<Speaker?> CachedSpeakerAsync(string sourceId, CancellationToken ct)
        => cache.GetOrCreateAsync($"join-speaker:{sourceId}", e => { e.AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(30); e.Size = 1; return talks.GetSpeakerAsync(sourceId, ct); });
}
