using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;
using Podium.Core.Abstractions;
using Podium.Core.Models;

namespace Podium.Web.Pages.Decks;

public sealed class DetailsModel(IDeckStore decks, ISourceStore sources, IBuildStore builds, IGrantStore grants, IShareLinkStore links, IViewHistoryStore views, ISessionStore sessions, IAccessRequestStore accessRequests, IAuditStore audit, ITalkStore talks, Podium.Web.Serving.JoinInfoService joinInfo, Microsoft.Extensions.Options.IOptions<Podium.Web.Configuration.PodiumOptions> options) : PageModel
{
    public IReadOnlyList<AuditEntry> Activity { get; private set; } = [];
    public IReadOnlyList<AccessRequest> PendingRequests { get; private set; } = [];
    public IReadOnlyList<Session> Sessions { get; private set; } = [];
    public Session? LiveSession => Sessions.FirstOrDefault(s => s.EndedAt is null && s.Id == Deck.LiveSessionId);
    /// <summary>The join screen's resources (talk, deck, today's event), whether they are shown or not.</summary>
    public IReadOnlyList<Resource> JoinResources { get; private set; } = [];
    /// <summary>The talk's public page when the talk is public (what the join screen's second QR opens).</summary>
    public string? JoinTalkPage { get; private set; }
    /// <summary>Where the Join shortcut goes in the served build (a slide you designed), and its placeholder boxes.</summary>
    public Podium.Web.Serving.JoinFacts JoinFacts { get; private set; } = Podium.Web.Serving.JoinFacts.None;
    public IReadOnlyList<ViewEvent> RecentViews { get; private set; } = [];
    public int Views7d { get; private set; }
    public int Views30d { get; private set; }
    public int DistinctViewers30d { get; private set; }
    public Deck Deck { get; private set; } = default!;
    public Source? Source { get; private set; }
    public IReadOnlyList<Build> Builds { get; private set; } = [];
    public IReadOnlyList<Grant> Grants { get; private set; } = [];
    public IReadOnlyList<ShareLink> Links { get; private set; } = [];
    public Build? CurrentBuild { get; private set; }
    /// <summary>The talk this deck is a variant of, with its sibling decks and the events that used this deck.</summary>
    public Talk? Talk { get; private set; }
    public IReadOnlyList<Deck> Siblings { get; private set; } = [];
    public IReadOnlyList<Submission> DeckSubmissions { get; private set; } = [];
    [BindProperty(SupportsGet = true)] public bool NotBuilt { get; set; }
    public string Origin => $"{Request.Scheme}://{Request.Host}";
    /// <summary>The public hostname (what the room should type), independent of how the owner reached this page.</summary>
    public string PublicOrigin => options.Value.PublicBaseUrl.ToString().TrimEnd('/');

    public async Task<IActionResult> OnGetAsync(string slug, CancellationToken ct)
    {
        var deck = await decks.GetAsync(slug, ct);
        if (deck is null) return NotFound();
        // This page prints durable secrets (share-link ids, join code); it stays out of HTTPS response compression so a
        // compression oracle (BREACH) has nothing to measure here. Everything else on the site compresses.
        if (HttpContext.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpsCompressionFeature>() is { } compression)
            compression.Mode = Microsoft.AspNetCore.Http.Features.HttpsCompressionMode.DoNotCompress;
        Deck = deck;
        Source = await sources.GetAsync(deck.SourceId, ct);
        Builds = await builds.ListForDeckAsync(slug, 15, ct);
        Grants = await grants.ListForDeckAsync(slug, ct);
        Links = await links.ListForDeckAsync(slug, ct);
        CurrentBuild = deck.CurrentBuildId is null ? null : Builds.FirstOrDefault(b => b.Id == deck.CurrentBuildId) ?? await builds.GetAsync(slug, deck.CurrentBuildId, ct);
        RecentViews = await views.RecentForDeckAsync(slug, 200, ct);
        Sessions = await sessions.ListForDeckAsync(slug, 10, ct);
        PendingRequests = (await accessRequests.ListForDeckAsync(slug, ct)).Where(r => r.Status == AccessRequestStatus.Pending).ToList();
        Activity = await audit.RecentAsync(slug, 15, ct);
        if (deck.TalkId is not null && await talks.GetAsync(deck.TalkId, ct) is { Archived: false } talk)
        {
            Talk = talk;
            var siblings = new List<Deck>();
            foreach (var other in talk.DeckSlugs.Where(s => s != slug))
                if (await decks.GetAsync(other, ct) is { Archived: false } sibling) siblings.Add(sibling);
            Siblings = siblings;
            DeckSubmissions = talk.Submissions.Where(s => s.DeckSlug == slug || s.SessionDeckSlug == slug).OrderByDescending(s => s.Date).ToList();
        }
        var day = DateOnly.FromDateTime((LiveSession?.StartedAt ?? DateTimeOffset.UtcNow).UtcDateTime);
        JoinResources = joinInfo.Resources(deck, Talk, Talk is null ? null : Podium.Web.Serving.JoinInfoService.MatchSubmission(Talk, deck, day));
        JoinTalkPage = joinInfo.TalkPageUrl(Talk);
        JoinFacts = await joinInfo.FactsAsync(deck, ct);
        var now = DateTimeOffset.UtcNow;
        Views7d = RecentViews.Count(v => v.At > now.AddDays(-7));
        Views30d = RecentViews.Count(v => v.At > now.AddDays(-30));
        DistinctViewers30d = RecentViews.Where(v => v.At > now.AddDays(-30)).Select(v => v.Principal).Distinct().Count();
        return Page();
    }
}
