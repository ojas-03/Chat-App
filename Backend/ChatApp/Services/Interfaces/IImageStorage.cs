namespace ChatApp.Services.Interfaces;

public sealed record StoredImage(string Url, string PublicId);

public static class ImageFolders
{
    public const string ProfilePictures = "profile-pictures";
    public const string Messages = "messages";
}

public interface IImageStorage
{
    /// <exception cref="Common.BadRequestException">The file is empty, too large or not an allowed image type.</exception>
    /// <exception cref="Common.ServiceUnavailableException">Storage is not configured or the upload failed.</exception>
    Task<StoredImage> UploadAsync(IFormFile file, string folder, CancellationToken cancellationToken);

    /// <summary>Best effort: failures are logged, never thrown.</summary>
    Task TryDeleteAsync(string publicId, CancellationToken cancellationToken);
}
