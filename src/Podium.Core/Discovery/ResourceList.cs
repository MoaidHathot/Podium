using System.Text.RegularExpressions;
using Podium.Core.Models;

namespace Podium.Core.Discovery;

/// <summary>
/// Links for the room, written as a markdown list under <c>## Resources</c> in abstract.md (the whole talk) or in a
/// submission file (one event), or as <c>resources:</c> in .podium.yml (one deck). Every list item that carries an
/// http(s) link becomes one resource:
/// <code>
/// - [Demo repository](https://github.com/you/demo): everything from the live demos
/// - Dapr docs: https://docs.dapr.io
/// - https://example.com/slides
/// </code>
/// Anything else (prose, other schemes) is skipped; titles and notes come out as plain text.
/// </summary>
public static partial class ResourceList
{
    /// <summary>Most links a list contributes, and most links shown in total.</summary>
    public const int Max = 12;

    public static IReadOnlyList<Resource> Parse(string? markdown)
    {
        var list = new List<Resource>();
        if (string.IsNullOrWhiteSpace(markdown)) return list;
        var inFence = false;
        foreach (var line in markdown.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n'))
        {
            if (line.TrimStart().StartsWith("```", StringComparison.Ordinal)) { inFence = !inFence; continue; }
            if (inFence || ListItem().Match(line) is not { Success: true } item) continue;
            if (FromItem(item.Groups[1].Value) is { } r) list.Add(r);
            if (list.Count >= Max) break;
        }
        return list;
    }

    /// <summary>One list item's text (without its bullet): <c>[title](url) note</c>, <c>title: url note</c> or <c>url note</c>.</summary>
    public static Resource? FromItem(string? text)
    {
        text = text?.Trim();
        if (string.IsNullOrEmpty(text)) return null;
        if (MarkdownLink().Match(text) is { Success: true } link)
            return Create(link.Groups["title"].Value, link.Groups["url"].Value, text[link.Length..]);
        if (AutoLink().Match(text) is { Success: true } auto)
            return Create(null, auto.Groups["url"].Value, text[auto.Length..]);
        if (BareUrl().Match(text) is { Success: true } bare)
        {
            var url = TrimUrl(bare.Value);
            return Create(text[..bare.Index], url, text[(bare.Index + url.Length)..]);
        }
        return null;
    }

    /// <summary>A resource from loose parts (only http/https URLs); the title defaults to the URL's host and path.</summary>
    public static Resource? Create(string? title, string? url, string? note)
    {
        if (SafeUrl(url) is not { } safe) return null;
        var t = Clean(TrimSeparators(title), 120);
        var n = Clean(TrimSeparators(note), 200);
        // Leftover punctuation ("." after a bare URL at the end of a sentence) is not a title or a note.
        if (!t.Any(char.IsLetterOrDigit)) t = "";
        if (!n.Any(char.IsLetterOrDigit)) n = "";
        return new Resource(t.Length > 0 ? t : TitleFromUrl(safe), safe, n.Length > 0 ? n : null);
    }

    /// <summary>Lists in order of precedence; the first occurrence of a URL wins and the result stops at <see cref="Max"/>.</summary>
    public static IReadOnlyList<Resource> Merge(params IEnumerable<Resource>?[] lists)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var merged = new List<Resource>();
        foreach (var list in lists)
        {
            if (list is null) continue;
            foreach (var r in list)
            {
                if (!seen.Add(r.Url.TrimEnd('/'))) continue;
                merged.Add(r);
                if (merged.Count >= Max) return merged;
            }
        }
        return merged;
    }

    /// <summary>An absolute http(s) URL as the browser should open it, or null.</summary>
    public static string? SafeUrl(string? value)
    {
        value = value?.Trim();
        if (string.IsNullOrEmpty(value) || value.Length > 2000) return null;
        return Uri.TryCreate(value, UriKind.Absolute, out var u) && (u.Scheme == Uri.UriSchemeHttps || u.Scheme == Uri.UriSchemeHttp) && u.Host.Length > 0 ? u.AbsoluteUri : null;
    }

    /// <summary>"github.com/you/demo" for https://www.github.com/you/demo/.</summary>
    public static string TitleFromUrl(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u)) return url;
        var host = u.Host.StartsWith("www.", StringComparison.OrdinalIgnoreCase) ? u.Host[4..] : u.Host;
        var path = u.AbsolutePath.TrimEnd('/');
        var title = host + (path.Length > 0 ? Uri.UnescapeDataString(path) : "");
        return title.Length <= 80 ? title : title[..79] + "…";
    }

    private static string TrimSeparators(string? s) => (s ?? "").Trim().Trim(':', '-', '\u2014', '\u2013', '|', '\u00B7').Trim();

    private static string Clean(string s, int max)
    {
        s = InlineLink().Replace(s, "$1");
        s = Tags().Replace(s, " ");
        s = s.Replace("**", "", StringComparison.Ordinal).Replace("__", "", StringComparison.Ordinal).Replace("`", "", StringComparison.Ordinal).Replace("*", "", StringComparison.Ordinal);
        s = Spaces().Replace(s, " ").Trim();
        return s.Length <= max ? s : s[..(max - 1)].TrimEnd() + "…";
    }

    /// <summary>A bare URL stops before trailing sentence punctuation and before a closing parenthesis it did not open.</summary>
    private static string TrimUrl(string url)
    {
        url = url.TrimEnd('.', ',', ';', ':', '!', '?', '\'', '"');
        while (url.EndsWith(')') && url.Count(c => c == ')') > url.Count(c => c == '(')) url = url[..^1];
        return url;
    }

    [GeneratedRegex(@"^\s*(?:[-*+]|\d{1,3}[.)])\s+(.+)$")]
    private static partial Regex ListItem();
    [GeneratedRegex(@"^\[(?<title>[^\]]{1,300})\]\(\s*<?(?<url>[^)\s>]+)>?(?:\s+""[^""]*"")?\s*\)")]
    private static partial Regex MarkdownLink();
    [GeneratedRegex(@"^<(?<url>https?://[^>\s]+)>")]
    private static partial Regex AutoLink();
    [GeneratedRegex(@"https?://[^\s<>""]+", RegexOptions.IgnoreCase)]
    private static partial Regex BareUrl();
    [GeneratedRegex(@"\[([^\]]*)\]\([^)]*\)")]
    private static partial Regex InlineLink();
    [GeneratedRegex(@"<[^>]{0,200}>")]
    private static partial Regex Tags();
    [GeneratedRegex(@"\s+")]
    private static partial Regex Spaces();
}
