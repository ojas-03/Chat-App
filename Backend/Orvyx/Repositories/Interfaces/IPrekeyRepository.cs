using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;

namespace Orvyx.Repositories.Interfaces;

public interface IPrekeyRepository
{
    /// <summary>Tracked, without one-time prekeys. Takes a row lock (FOR UPDATE); call inside a transaction.</summary>
    Task<PrekeyBundle?> GetBundleForUpdateAsync(Guid userId, CancellationToken cancellationToken);

    Task<PrekeyBundle?> GetBundleAsync(Guid userId, CancellationToken cancellationToken);

    /// <summary>Deletes the bundle (and, by cascade, its one-time prekeys) on the next save.</summary>
    void RemoveBundle(PrekeyBundle bundle);

    void AddBundle(PrekeyBundle bundle);
    void AddOneTimePrekeys(IEnumerable<OneTimePrekey> prekeys);

    /// <summary>Executes immediately. Deletes all one-time prekeys of the bundle.</summary>
    Task<int> DeleteOneTimePrekeysAsync(Guid bundleId, CancellationToken cancellationToken);

    /// <summary>
    /// Executes immediately and atomically: marks the lowest-numbered unconsumed prekey as consumed
    /// and returns it, or null when none are left. Concurrent callers never receive the same key.
    /// </summary>
    Task<OneTimePrekeyDto?> ConsumeOneTimePrekeyAsync(Guid bundleId, DateTime consumedAt, CancellationToken cancellationToken);

    /// <summary>Executes immediately. Reads the identity key under a shared row lock (FOR SHARE); call inside a transaction.</summary>
    Task<string?> GetIdentityKeyForShareAsync(Guid userId, CancellationToken cancellationToken);

    Task<int> CountUnconsumedAsync(Guid userId, CancellationToken cancellationToken);
}
