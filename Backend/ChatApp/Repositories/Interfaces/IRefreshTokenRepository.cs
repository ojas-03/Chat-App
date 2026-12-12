using ChatApp.Models.Entities;

namespace ChatApp.Repositories.Interfaces;

public interface IRefreshTokenRepository
{
    void Add(RefreshToken token);

    Task<RefreshToken?> GetByHashAsync(string tokenHash, CancellationToken cancellationToken);

    /// <summary>
    /// Executes immediately. Revokes the token only if it is still active; returns false when it
    /// was already revoked (e.g. by a concurrent refresh), which callers treat as token reuse.
    /// </summary>
    Task<bool> TryRevokeAsync(Guid tokenId, DateTime revokedAt, Guid? replacedByTokenId, CancellationToken cancellationToken);

    /// <summary>Executes immediately. Revokes every still-active token in the family.</summary>
    Task<int> RevokeFamilyAsync(Guid familyId, DateTime revokedAt, CancellationToken cancellationToken);
}
