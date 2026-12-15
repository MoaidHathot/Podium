using Podium.Core.Discovery;
using Podium.Core.Models;
using Podium.Web.Serving;

namespace Podium.Tests;

public class JoinTests
{
    [Fact]
    public void Resources_are_read_from_a_markdown_list_in_every_common_shape()
    {
        var list = ResourceList.Parse("""
            Links from the talk:

            - [Demo repository](https://github.com/you/demo): everything from the **live** demos
            - Dapr docs — https://docs.dapr.io/getting-started/
            * https://example.com/slides.
            1. <https://example.org/a> the autolink
            - [Not a link](javascript:alert(1))
            - just text
            ```
            - [In a fence](https://fenced.example/)
            ```
            """);
        Assert.Equal(4, list.Count);
        Assert.Equal(new Resource("Demo repository", "https://github.com/you/demo", "everything from the live demos"), list[0]);
        Assert.Equal(new Resource("Dapr docs", "https://docs.dapr.io/getting-started/"), list[1]);
        // No title: the URL's host and path stand in; the sentence's full stop is not part of the URL.
        Assert.Equal(new Resource("example.com/slides", "https://example.com/slides"), list[2]);
        Assert.Equal(new Resource("example.org/a", "https://example.org/a", "the autolink"), list[3]);
        Assert.Empty(ResourceList.Parse(null));
        Assert.Empty(ResourceList.Parse("No list here, just https://prose.example/ in a sentence."));
    }

    [Fact]
    public void Lists_merge_in_order_without_repeating_a_link_and_stop_at_twelve()
    {
        var talk = ResourceList.Parse("- [Repo](https://github.com/you/demo)\n- [Docs](https://docs.example/)");
        Resource[] deck = [new("Same repo", "https://github.com/you/demo/"), new("Deck only", "https://deck.example/")];
        Assert.Equal(["Repo", "Docs", "Deck only"], ResourceList.Merge(talk, deck, null).Select(r => r.Title));
        var many = Enumerable.Range(1, 20).Select(i => new Resource($"L{i}", $"https://l{i}.example/"));
        Assert.Equal(ResourceList.Max, ResourceList.Merge(many).Count);
    }

    [Fact]
    public void Podium_yml_sets_the_join_screen_and_the_deck_s_own_resources()
    {
        var cfg = DeckConfig.Parse("""
            join:
              talkPage: false
              speaker: no
            resources:
              - title: Demo repository
                url: https://github.com/you/demo
                note: the code
              - "[Docs](https://docs.example/start)"
              - https://plain.example/x
              - title: Not the web
                url: ftp://nope.example/
            """)!;
        Assert.Equal(new JoinSettings(Resources: true, TalkPage: false, Speaker: false), cfg.Join);
        Assert.Equal(3, cfg.Resources!.Count);
        Assert.Equal(new Resource("Demo repository", "https://github.com/you/demo", "the code"), cfg.Resources[0]);
        Assert.Equal("Docs", cfg.Resources[1].Title);
        Assert.Equal("plain.example/x", cfg.Resources[2].Title);
        // `join: false` keeps the screen to the QR, code and link; no resources key leaves the deck's list alone.
        Assert.Equal(new JoinSettings(false, false, false), DeckConfig.Parse("join: false")!.Join);
        Assert.Null(DeckConfig.Parse("title: x")!.Resources);
        Assert.Empty(DeckConfig.Parse("resources: []")!.Resources!);
    }

    [Fact]
    public void The_event_is_the_submission_within_a_day_for_this_deck_or_none_in_particular()
    {
        var deck = new Deck { Slug = "agents", SourceId = "o/r", Path = "agents", Entry = "slides.md", Kind = DeckKind.Slidev };
        var talk = new Talk
        {
            Id = "t", LocalId = "t", SourceId = "o/r", Path = "agents",
            Submissions =
            [
                new Submission { Key = "a", Event = "Other deck", Date = new DateOnly(2026, 3, 10), Status = "accepted", DeckSlug = "agents-workshop" },
                new Submission { Key = "b", Event = "NDC", Date = new DateOnly(2026, 3, 11), Status = "accepted" },
                new Submission { Key = "c", Event = "Declined", Date = new DateOnly(2026, 3, 10), Status = "declined" },
                new Submission { Key = "d", Event = "Last year", Date = new DateOnly(2025, 3, 10), Status = "delivered" },
            ],
        };
        Assert.Equal("NDC", JoinInfoService.MatchSubmission(talk, deck, new DateOnly(2026, 3, 10))!.Event);
        Assert.Null(JoinInfoService.MatchSubmission(talk, deck, new DateOnly(2026, 6, 1)));
    }
}
