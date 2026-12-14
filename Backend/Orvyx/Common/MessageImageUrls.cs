using System.Text.RegularExpressions;

namespace Orvyx.Common;

public static partial class MessageImageUrls
{
    private const string CloudinaryHost = "res.cloudinary.com";

    [GeneratedRegex(@"^(v\d+/)?(?<rest>.+)$")]
    private static partial Regex VersionPrefix();

    /// <summary>
    /// True when the URL is an image delivered from our Cloudinary account and uploaded by this sender:
    /// https://res.cloudinary.com/{cloudName}/image/upload/[v123/]{rootFolder}/messages/{senderId}/{file}.
    /// </summary>
    public static bool BelongsTo(string url, string cloudName, string rootFolder, Guid senderId)
    {
        if (string.IsNullOrWhiteSpace(cloudName)
            || !Uri.TryCreate(url, UriKind.Absolute, out var uri)
            || uri.Scheme != Uri.UriSchemeHttps
            || !string.Equals(uri.Host, CloudinaryHost, StringComparison.OrdinalIgnoreCase)
            || !uri.IsDefaultPort
            || !string.IsNullOrEmpty(uri.UserInfo))
        {
            return false;
        }

        var prefix = $"/{cloudName}/image/upload/";
        var path = uri.AbsolutePath;
        if (!path.StartsWith(prefix, StringComparison.Ordinal))
            return false;

        var rest = VersionPrefix().Match(path[prefix.Length..]).Groups["rest"].Value;
        var folder = $"{rootFolder}/messages/{senderId}/";
        if (!rest.StartsWith(folder, StringComparison.OrdinalIgnoreCase))
            return false;

        var file = rest[folder.Length..];
        return file.Length > 0 && !file.Contains('/') && file is not ("." or "..");
    }
}
