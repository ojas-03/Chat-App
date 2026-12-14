namespace Orvyx.Common;

public static class MessageImageUrls
{
    private const string CloudinaryHost = "res.cloudinary.com";

    /// <summary>True when the URL points at an image uploaded by this sender into the message folder.</summary>
    public static bool BelongsTo(string url, string rootFolder, Guid senderId) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttps
        && string.Equals(uri.Host, CloudinaryHost, StringComparison.OrdinalIgnoreCase)
        && uri.AbsolutePath.Contains($"/{rootFolder}/messages/{senderId}/", StringComparison.Ordinal);
}
