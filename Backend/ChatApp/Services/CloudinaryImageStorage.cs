using ChatApp.Common;
using ChatApp.Configuration;
using ChatApp.Services.Interfaces;
using CloudinaryDotNet;
using CloudinaryDotNet.Actions;
using Microsoft.Extensions.Options;

namespace ChatApp.Services;

public sealed class CloudinaryImageStorage : IImageStorage
{
    private static readonly HashSet<string> AllowedContentTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "image/jpeg", "image/png", "image/webp", "image/gif",
    };

    private readonly Cloudinary? _client;
    private readonly string _rootFolder;
    private readonly ILogger<CloudinaryImageStorage> _logger;

    public CloudinaryImageStorage(IOptions<CloudinaryOptions> options, ILogger<CloudinaryImageStorage> logger)
    {
        var settings = options.Value;
        _rootFolder = settings.RootFolder;
        _logger = logger;

        if (settings.IsConfigured)
        {
            _client = new Cloudinary(new Account(settings.CloudName, settings.ApiKey, settings.ApiSecret));
            _client.Api.Secure = true;
        }
    }

    public async Task<StoredImage> UploadAsync(IFormFile file, string folder, CancellationToken cancellationToken)
    {
        if (file.Length == 0)
            throw new BadRequestException("The image file is empty.");
        if (file.Length > ValidationLimits.MaxImageBytes)
            throw new BadRequestException($"The image must not exceed {ValidationLimits.MaxImageBytes / (1024 * 1024)} MB.");
        if (!AllowedContentTypes.Contains(file.ContentType))
            throw new BadRequestException("Only JPEG, PNG, WebP and GIF images are allowed.");

        var client = _client ?? throw new ServiceUnavailableException("Image uploads are not configured on this server.");

        await using var stream = file.OpenReadStream();
        var uploadParams = new ImageUploadParams
        {
            File = new FileDescription(file.FileName, stream),
            Folder = $"{_rootFolder}/{folder}",
            UseFilename = false,
            UniqueFilename = true,
            Overwrite = false,
            // Cap stored dimensions so oversized photos do not bloat storage or downloads.
            Transformation = new Transformation().Width(2048).Height(2048).Crop("limit"),
        };

        var result = await client.UploadAsync(uploadParams, cancellationToken);

        if (result.Error is not null || result.SecureUrl is null)
        {
            _logger.LogError("Image upload failed: {Error}", result.Error?.Message ?? "no URL returned");
            throw new ServiceUnavailableException("The image could not be uploaded. Please try again later.");
        }

        return new StoredImage(result.SecureUrl.ToString(), result.PublicId);
    }

    public async Task TryDeleteAsync(string publicId, CancellationToken cancellationToken)
    {
        if (_client is null)
            return;

        try
        {
            var result = await _client.DestroyAsync(new DeletionParams(publicId) { ResourceType = ResourceType.Image });
            if (result.Result != "ok")
                _logger.LogWarning("Deleting image {PublicId} returned {Result}", publicId, result.Result);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Deleting image {PublicId} failed", publicId);
        }
    }
}
