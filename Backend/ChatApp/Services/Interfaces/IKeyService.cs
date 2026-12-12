using ChatApp.Models.DTOs;

namespace ChatApp.Services.Interfaces;

public interface IKeyService
{
    /// <summary>
    /// Creates or updates the caller's bundle and adds one-time prekeys. A new identity key
    /// (e.g. after reinstall) discards all previous one-time prekeys and notifies chat partners.
    /// </summary>
    Task UploadBundleAsync(Guid userId, UploadPrekeyBundleRequest request, CancellationToken cancellationToken);

    /// <summary>Returns the target's bundle and atomically consumes one of their one-time prekeys.</summary>
    Task<PrekeyBundleResponse> FetchBundleAsync(Guid targetUserId, CancellationToken cancellationToken);

    Task<PrekeyCountResponse> GetPrekeyCountAsync(Guid userId, CancellationToken cancellationToken);
}
