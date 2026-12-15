using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Podium.Core.Abstractions;
using Podium.Core.Models;

namespace Podium.Tests.Web;

[Collection(nameof(WebCollection))]
public sealed class JoinScreenTests(PodiumWebFactory app)
{
    /// <summary>A public deck of a public talk with resources at every level, the speaker, and an event today.</summary>
    private async Task<Deck> SeedTalkDeckAsync(string slug)
    {
        var deck = await app.SeedDeckAsync(slug, Visibility.Public);
        var talks = app.Services.GetRequiredService<ITalkStore>();
        var talk = new Talk
        {
            Id = $"owner-slides-{slug}", LocalId = slug, SourceId = "owner/slides", Path = deck.Path, Title = $"The {slug} talk", Public = true, DeckSlugs = [slug],
            Parts = [new TalkPart("Resources", "- [Demo repository](https://github.com/you/demo): the code\n- https://docs.example/start")],
            Submissions = [new Submission { Key = "today", Event = "SmokeConf", Date = DateOnly.FromDateTime(DateTime.UtcNow), Status = "accepted", Parts = [new TalkPart("Resources", "- [Rate this talk](https://feedback.example/42)")] }],
        };
        await talks.UpsertAsync(talk);
        if (await talks.GetSpeakerAsync("owner/slides") is null)
            await talks.UpsertSpeakerAsync(new Speaker { SourceId = "owner/slides", Name = "Ada Lovelace", Tagline = "Engineer", Photo = "photo.jpg" });
        var decks = app.Services.GetRequiredService<IDeckStore>();
        deck = (await decks.GetAsync(slug))! with { TalkId = talk.Id, Resources = [new Resource("Deck notes", "https://deck.example/notes")] };
        await decks.UpsertAsync(deck);
        app.Services.GetRequiredService<Podium.Web.Serving.DeckAccessService>().Invalidate(slug);
        return deck;
    }

    /// <summary>The API leaves out null properties: absent or null both mean "none".</summary>
    private static bool None(JsonElement e, string name) => !e.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null;

    [Fact]
    public async Task Presenters_get_the_code_the_room_gets_the_links_and_a_rehearsal_looks_like_the_talk()
    {
        var deck = await SeedTalkDeckAsync("join-info-deck");
        var owner = await app.OwnerClientAsync();
        var anon = app.Client();

        // Not live: the join screen still has everything it shows, with the page where the room types a code.
        var idle = await owner.GetFromJsonAsync<JsonElement>($"/d/{deck.Slug}/join.json");
        Assert.False(idle.GetProperty("live").GetBoolean());
        Assert.True(None(idle, "code"));
        Assert.Equal($"{PodiumWebFactory.PublicOrigin}/j", idle.GetProperty("url").GetString());
        Assert.Contains("qr.svg?join=1&v=idle", idle.GetProperty("qr").GetString());
        Assert.Equal("The join-info-deck talk", idle.GetProperty("title").GetString());
        Assert.Equal("Ada Lovelace", idle.GetProperty("speaker").GetProperty("name").GetString());
        // Resources: the talk's, then the deck's (.podium.yml), then today's event's.
        Assert.Equal(["Demo repository", "docs.example/start", "Deck notes", "Rate this talk"], idle.GetProperty("resources").EnumerateArray().Select(r => r.GetProperty("title").GetString()));
        Assert.Equal($"{PodiumWebFactory.PublicOrigin}/talks/owner-slides-join-info-deck", idle.GetProperty("talkPage").GetProperty("url").GetString());
        Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/d/{deck.Slug}/qr.svg?join=1&v=idle")).StatusCode);

        // The room (anyone who may see this public deck) gets the links and the talk page, never the code.
        var room = await anon.GetFromJsonAsync<JsonElement>($"/d/{deck.Slug}/join.json");
        Assert.Equal(4, room.GetProperty("resources").GetArrayLength());
        Assert.False(room.TryGetProperty("code", out _));
        Assert.False(room.TryGetProperty("url", out _));
        Assert.False(room.TryGetProperty("qr", out _));
        Assert.Equal(HttpStatusCode.OK, (await anon.GetAsync($"/d/{deck.Slug}/qr.svg?resource=1")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await anon.GetAsync($"/d/{deck.Slug}/qr.svg?talk=1")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await anon.GetAsync($"/d/{deck.Slug}/qr.svg?resource=9")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await anon.GetAsync($"/d/{deck.Slug}/qr.svg?join=1")).StatusCode);

        // Live: the session's code and short link, without the talk clock running yet.
        var started = await owner.PostAsJsonAsync($"/api/decks/{deck.Slug}/sessions", new { plannedMinutes = 30, holdDeploys = false, freeze = false });
        Assert.Equal(HttpStatusCode.OK, started.StatusCode);
        var live = await owner.GetFromJsonAsync<JsonElement>($"/d/{deck.Slug}/join.json");
        Assert.True(live.GetProperty("live").GetBoolean());
        var code = live.GetProperty("code").GetString()!;
        Assert.Matches("^[A-Z2-9]{3}-[A-Z2-9]{3}$", code);
        Assert.Equal($"{PodiumWebFactory.PublicOrigin}/j/{code}", live.GetProperty("url").GetString());
        Assert.True(None(live, "clockStartedAt"));
        Assert.True(None(await owner.GetFromJsonAsync<JsonElement>($"/d/{deck.Slug}/session.json"), "clockStartedAt"));

        // The owner trims the screen down to the QR, code and link.
        Assert.Equal(HttpStatusCode.OK, (await owner.PatchAsJsonAsync($"/api/decks/{deck.Slug}", new { join = new { resources = false, talkPage = false, speaker = false } })).StatusCode);
        var trimmed = await owner.GetFromJsonAsync<JsonElement>($"/d/{deck.Slug}/join.json");
        Assert.Equal(0, trimmed.GetProperty("resources").GetArrayLength());
        Assert.True(None(trimmed, "talkPage"));
        Assert.True(None(trimmed, "speaker"));
        Assert.Equal(HttpStatusCode.NotFound, (await anon.GetAsync($"/d/{deck.Slug}/qr.svg?talk=1")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await anon.GetAsync($"/d/{deck.Slug}/qr.svg?resource=1")).StatusCode);

        // Presenter tooling stays on the main origin.
        var bounced = await app.Client(PodiumWebFactory.ExternalOrigin).GetAsync($"/d/{deck.Slug}/join.json");
        Assert.Equal(HttpStatusCode.Redirect, bounced.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await app.Client().GetAsync($"/d/{(await app.SeedDeckAsync("join-private-deck")).Slug}/join.json")).StatusCode);

        await owner.PostAsync($"/api/decks/{deck.Slug}/sessions/end?unfreeze=true", null);
    }

    [Fact]
    public async Task The_join_slide_and_page_placeholders_come_from_the_served_build()
    {
        var owner = await app.OwnerClientAsync();
        var decks = app.Services.GetRequiredService<IDeckStore>();

        // Slidev: notes.mjs flags the slide marked `podium: join` (or carrying a QR placeholder).
        var slidev = await app.SeedDeckAsync("join-slide-deck", Visibility.Public);
        app.Artifacts.PutArtifact(slidev.Slug, slidev.CurrentBuildId!, ArtifactKind.Notes, "application/json", """[{"index":1,"title":"Hi"},{"index":4,"title":"Join","podium":"join"}]"""u8.ToArray());
        await decks.UpsertAsync(slidev with { CurrentHasNotes = true });
        app.Services.GetRequiredService<Podium.Web.Serving.DeckAccessService>().Invalidate(slidev.Slug);
        var info = await owner.GetFromJsonAsync<JsonElement>($"/d/{slidev.Slug}/join.json");
        Assert.Equal(4, info.GetProperty("joinSlide").GetInt32());
        Assert.Equal(0, info.GetProperty("placeholders").GetArrayLength());
        // Going live records it, so stepping onto the join slide does not start the talk's clock.
        var started = await (await owner.PostAsJsonAsync($"/api/decks/{slidev.Slug}/sessions", new { plannedMinutes = 20, holdDeploys = false, freeze = false })).Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(4, started.GetProperty("session").GetProperty("joinSlide").GetInt32());
        await owner.PostAsync($"/api/decks/{slidev.Slug}/sessions/end?unfreeze=true", null);

        // Rendered pages: the boxes where the builder found the placeholder QR; malformed ones are dropped.
        var pdf = await app.SeedDeckAsync("join-pdf-deck", Visibility.Public, kind: DeckKind.Pdf);
        app.Artifacts.PutArtifact(pdf.Slug, pdf.CurrentBuildId!, ArtifactKind.SlideSheetMeta, "application/json",
            """{"count":9,"cols":6,"rows":2,"cellWidth":320,"cellHeight":180,"join":[{"slide":7,"x":0.6,"y":0.2,"w":0.25,"h":0.44},{"slide":9,"x":0.9,"y":0.2,"w":0.5,"h":0.1},{"slide":"x"}]}"""u8.ToArray());
        await decks.UpsertAsync(pdf with { CurrentHasSlideSheet = true });
        app.Services.GetRequiredService<Podium.Web.Serving.DeckAccessService>().Invalidate(pdf.Slug);
        var pages = await owner.GetFromJsonAsync<JsonElement>($"/d/{pdf.Slug}/join.json");
        Assert.Equal(7, pages.GetProperty("joinSlide").GetInt32());
        var box = Assert.Single(pages.GetProperty("placeholders").EnumerateArray());
        Assert.Equal(7, box.GetProperty("slide").GetInt32());
        Assert.Equal(0.25, box.GetProperty("w").GetDouble());
    }

    [Fact]
    public async Task The_room_types_a_code_at_slash_j_and_the_placeholder_qr_is_downloadable()
    {
        var anon = app.Client();
        var page = await anon.SendAsync(PodiumWebFactory.Navigation("/j"));
        Assert.Equal(HttpStatusCode.OK, page.StatusCode);
        var html = await page.Content.ReadAsStringAsync();
        Assert.Contains("action=\"/j\"", html);
        Assert.Contains("name=\"code\"", html);
        var hop = await anon.SendAsync(PodiumWebFactory.Navigation("/j?code=abc 234"));
        Assert.Equal(HttpStatusCode.Redirect, hop.StatusCode);
        Assert.Equal("/j/ABC-234", hop.Headers.Location!.ToString());
        Assert.Contains("not a code", await (await anon.SendAsync(PodiumWebFactory.Navigation("/j?code=nope"))).Content.ReadAsStringAsync());

        var svg = await anon.GetAsync("/j/placeholder.svg");
        Assert.Equal(HttpStatusCode.OK, svg.StatusCode);
        Assert.Equal("image/svg+xml", svg.Content.Headers.ContentType!.MediaType);
        var png = await anon.GetAsync("/j/placeholder.png");
        Assert.Equal("image/png", png.Content.Headers.ContentType!.MediaType);
        Assert.Equal(new byte[] { 0x89, 0x50, 0x4E, 0x47 }, (await png.Content.ReadAsByteArrayAsync())[..4]);
    }
}
