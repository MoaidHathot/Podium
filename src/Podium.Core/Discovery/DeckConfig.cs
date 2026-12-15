using Podium.Core.Models;
using YamlDotNet.RepresentationModel;

namespace Podium.Core.Discovery;

/// <summary>
/// Optional, repository-managed deck settings read from <c>.podium.yml</c> next to the deck entry (trusted sources only).
/// Declarative fields (title, alias, tags, exports, notes policy, audience features) are re-applied on every sync;
/// <c>visibility</c> only seeds a newly discovered deck, because it is security-sensitive and the owner's choice in
/// the UI must win.
/// <code>
/// audience:
///   reactions: true
///   questions: true
///   polls: true
///   floatReactions: true   # emoji float across the projector
///   nicknames: true        # questions may carry a name
/// viewers:
///   presenterView: false   # non-presenters may open the presenter view / notes viewer
///   browseAhead: false     # while live, non-presenters may move past your slide
/// join:                    # the join screen (Shift+J, or Join on the phone remote)
///   resources: true        # list the resources below (and the talk's ## Resources)
///   talkPage: true         # a second QR to the talk's public page
///   speaker: true          # your name and photo from speaker.md
/// resources:               # links for the room: title/url/note, a markdown link, or a bare URL
///   - title: Demo repository
///     url: https://github.com/you/demo
///     note: everything from the live demos
///   - "[Docs](https://example.com/docs)"
/// talk: my-talk-id         # this deck is a variant of the talk whose abstract.md lives in another folder
/// entry: 2025_11_18.md     # presenterm: which markdown file the plain deck URL serves (default: newest dated file)
/// </code>
/// </summary>
public sealed record DeckConfig(string? Title, string? Alias, IReadOnlyList<string>? Tags, bool? ExportPdf, bool? ExportPptx, bool? StripNotes, Visibility? Visibility, bool? NpmScripts, AudienceSettings? Audience = null, ViewerSettings? Viewers = null, string? Talk = null, string? Entry = null, JoinSettings? Join = null, IReadOnlyList<Resource>? Resources = null)
{
    public static readonly string[] FileNames = [".podium.yml", ".podium.yaml", "podium.yml"];

    public static DeckConfig? Parse(string yaml)
    {
        try
        {
            var stream = new YamlStream();
            stream.Load(new StringReader(yaml));
            if (stream.Documents.Count == 0 || stream.Documents[0].RootNode is not YamlMappingNode map) return null;
            string? Str(string key) => map.Children.TryGetValue(new YamlScalarNode(key), out var n) && n is YamlScalarNode s ? s.Value : null;
            bool? Bool(string key) => Str(key) is { } v ? ParseBool(v) : null;
            IReadOnlyList<string>? tags = null;
            if (map.Children.TryGetValue(new YamlScalarNode("tags"), out var tn))
            {
                tags = tn switch
                {
                    YamlSequenceNode seq => seq.Children.OfType<YamlScalarNode>().Select(x => x.Value ?? "").Where(x => x.Length > 0).Select(x => x.Trim().ToLowerInvariant()).Distinct().Take(20).ToList(),
                    YamlScalarNode sc => (sc.Value ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).Select(x => x.ToLowerInvariant()).Distinct().Take(20).ToList(),
                    _ => null,
                };
            }
            Visibility? vis = Str("visibility") is { } vs && Enum.TryParse<Visibility>(vs, true, out var parsed) ? parsed : null;
            var alias = Str("alias") is { } a ? Core.Slug.Normalize(a) : null;
            var title = Str("title")?.Trim();
            AudienceSettings? audience = null;
            if (map.Children.TryGetValue(new YamlScalarNode("audience"), out var an))
            {
                if (an is YamlMappingNode am)
                {
                    string? AStr(params string[] keys) { foreach (var k in keys) if (am.Children.TryGetValue(new YamlScalarNode(k), out var v) && v is YamlScalarNode s) return s.Value; return null; }
                    bool ABool(bool fallback, params string[] keys) => AStr(keys) is { } v ? ParseBool(v) : fallback;
                    var d = AudienceSettings.Default;
                    audience = new AudienceSettings(ABool(d.Reactions, "reactions"), ABool(d.Questions, "questions"), ABool(d.Polls, "polls"), ABool(d.FloatReactions, "floatReactions", "float_reactions"), ABool(d.Nicknames, "nicknames"));
                }
                else if (an is YamlScalarNode asc && !ParseBool(asc.Value ?? ""))
                {
                    // `audience: false` switches everything off at once.
                    audience = new AudienceSettings(false, false, false, false, false);
                }
            }
            ViewerSettings? viewers = null;
            if (map.Children.TryGetValue(new YamlScalarNode("viewers"), out var vn) && vn is YamlMappingNode vm)
            {
                string? VStr(params string[] keys) { foreach (var k in keys) if (vm.Children.TryGetValue(new YamlScalarNode(k), out var v) && v is YamlScalarNode s) return s.Value; return null; }
                bool VBool(bool fallback, params string[] keys) => VStr(keys) is { } v ? ParseBool(v) : fallback;
                var dv = ViewerSettings.Default;
                viewers = new ViewerSettings(VBool(dv.PresenterView, "presenterView", "presenter_view"), VBool(dv.BrowseAhead, "browseAhead", "browse_ahead"));
            }
            var talkRef = Str("talk") is { } talkRaw && Core.Slug.Normalize(talkRaw) is { Length: >= 2 } talkNorm ? talkNorm : null;
            var entry = Str("entry")?.Trim();
            if (entry is not null && (entry.Length > 200 || entry.Contains('/') || entry.Contains('\\') || !entry.EndsWith(".md", StringComparison.OrdinalIgnoreCase))) entry = null;
            JoinSettings? join = null;
            if (map.Children.TryGetValue(new YamlScalarNode("join"), out var jn))
            {
                if (jn is YamlMappingNode jm)
                {
                    string? JStr(params string[] keys) { foreach (var k in keys) if (jm.Children.TryGetValue(new YamlScalarNode(k), out var v) && v is YamlScalarNode s) return s.Value; return null; }
                    bool JBool(bool fallback, params string[] keys) => JStr(keys) is { } v ? ParseBool(v) : fallback;
                    var dj = JoinSettings.Default;
                    join = new JoinSettings(JBool(dj.Resources, "resources"), JBool(dj.TalkPage, "talkPage", "talk_page"), JBool(dj.Speaker, "speaker"));
                }
                else if (jn is YamlScalarNode jsc && !ParseBool(jsc.Value ?? ""))
                {
                    // `join: false` keeps the join screen to the QR, code and link.
                    join = new JoinSettings(false, false, false);
                }
            }
            IReadOnlyList<Resource>? resources = null;
            if (map.Children.TryGetValue(new YamlScalarNode("resources"), out var rn) && rn is YamlSequenceNode rs)
            {
                var list = new List<Resource>();
                foreach (var item in rs.Children)
                {
                    var r = item switch
                    {
                        YamlMappingNode im => ResourceList.Create(MapStr(im, "title", "name"), MapStr(im, "url", "href", "link"), MapStr(im, "note", "description")),
                        YamlScalarNode isc => ResourceList.FromItem(isc.Value),
                        _ => null,
                    };
                    if (r is not null) list.Add(r);
                    if (list.Count >= ResourceList.Max) break;
                }
                resources = list;
            }
            return new DeckConfig(string.IsNullOrEmpty(title) ? null : title.Length > 200 ? title[..200] : title, alias, tags, Bool("exportPdf") ?? Bool("export_pdf"), Bool("exportPptx") ?? Bool("export_pptx"), Bool("stripNotes") ?? Bool("strip_notes"), vis, Bool("npmScripts") ?? Bool("npm_scripts"), audience, viewers, talkRef, entry, join, resources);
        }
        catch (YamlDotNet.Core.YamlException) { return null; }
    }

    private static string? MapStr(YamlMappingNode map, params string[] keys)
    {
        foreach (var k in keys) if (map.Children.TryGetValue(new YamlScalarNode(k), out var v) && v is YamlScalarNode s) return s.Value;
        return null;
    }

    private static bool ParseBool(string v) => v.Equals("true", StringComparison.OrdinalIgnoreCase) || v == "1" || v.Equals("yes", StringComparison.OrdinalIgnoreCase) || v.Equals("on", StringComparison.OrdinalIgnoreCase);
}
