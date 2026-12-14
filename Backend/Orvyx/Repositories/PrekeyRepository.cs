using Orvyx.Data;
using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Microsoft.EntityFrameworkCore;

namespace Orvyx.Repositories;

public sealed class PrekeyRepository(AppDbContext dbContext) : IPrekeyRepository
{
    public async Task<PrekeyBundle?> GetBundleForUpdateAsync(Guid userId, CancellationToken cancellationToken)
    {
        // FOR UPDATE makes upload and retire wait for each other and for the delivery gate's FOR SHARE.
        // Not composable (no FirstOrDefault, which would wrap it in a subquery), so materialise it as-is.
        var bundles = await dbContext.PrekeyBundles
            .FromSqlInterpolated($"SELECT * FROM orvyx.prekey_bundles WHERE user_id = {userId} FOR UPDATE")
            .ToListAsync(cancellationToken);
        return bundles.FirstOrDefault();
    }

    public void RemoveBundle(PrekeyBundle bundle) => dbContext.PrekeyBundles.Remove(bundle);

    public Task<PrekeyBundle?> GetBundleAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.PrekeyBundles.AsNoTracking().FirstOrDefaultAsync(b => b.UserId == userId, cancellationToken);

    public void AddBundle(PrekeyBundle bundle) => dbContext.PrekeyBundles.Add(bundle);

    public void AddOneTimePrekeys(IEnumerable<OneTimePrekey> prekeys) => dbContext.OneTimePrekeys.AddRange(prekeys);

    public Task<int> DeleteOneTimePrekeysAsync(Guid bundleId, CancellationToken cancellationToken) =>
        dbContext.OneTimePrekeys.Where(o => o.BundleId == bundleId).ExecuteDeleteAsync(cancellationToken);

    public async Task<OneTimePrekeyDto?> ConsumeOneTimePrekeyAsync(
        Guid bundleId, DateTime consumedAt, CancellationToken cancellationToken)
    {
        // A single UPDATE ... RETURNING is atomic; FOR UPDATE SKIP LOCKED makes concurrent fetches
        // pick different rows instead of waiting on (and then re-reading) the same one.
        // Not composable: EF must not wrap this in a subquery, so materialise it as-is. Columns map to
        // ConsumedPrekeyRow through the snake_case naming convention.
        var rows = await dbContext.Database.SqlQuery<ConsumedPrekeyRow>($"""
            UPDATE orvyx.one_time_prekeys
            SET is_consumed = TRUE, consumed_at = {consumedAt}
            WHERE id = (
                SELECT id FROM orvyx.one_time_prekeys
                WHERE bundle_id = {bundleId} AND NOT is_consumed
                ORDER BY key_id
                LIMIT 1
                FOR UPDATE SKIP LOCKED)
            RETURNING key_id, public_key
            """).ToListAsync(cancellationToken);

        return rows is [var row] ? new OneTimePrekeyDto(row.KeyId, row.PublicKey) : null;
    }

    public async Task<string?> GetIdentityKeyForShareAsync(Guid userId, CancellationToken cancellationToken)
    {
        var keys = await dbContext.Database.SqlQuery<string>($"""
            SELECT identity_public_key AS "Value"
            FROM orvyx.prekey_bundles
            WHERE user_id = {userId}
            FOR SHARE
            """).ToListAsync(cancellationToken);
        return keys.FirstOrDefault();
    }

    public Task<int> CountUnconsumedAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.OneTimePrekeys.CountAsync(o => o.Bundle.UserId == userId && !o.IsConsumed, cancellationToken);

    private sealed class ConsumedPrekeyRow
    {
        public int KeyId { get; init; }
        public string PublicKey { get; init; } = string.Empty;
    }
}
