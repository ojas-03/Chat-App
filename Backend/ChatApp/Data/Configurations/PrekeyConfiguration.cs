using ChatApp.Common;
using ChatApp.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace ChatApp.Data.Configurations;

public sealed class PrekeyBundleConfiguration : IEntityTypeConfiguration<PrekeyBundle>
{
    public void Configure(EntityTypeBuilder<PrekeyBundle> builder)
    {
        builder.Property(p => p.IdentityPublicKey).HasMaxLength(ValidationLimits.PublicKeyMaxLength);
        builder.Property(p => p.SignedPrekey).HasMaxLength(ValidationLimits.PublicKeyMaxLength);
        builder.Property(p => p.SignedPrekeySignature).HasMaxLength(ValidationLimits.PublicKeyMaxLength);

        builder.HasOne(p => p.User)
            .WithMany()
            .HasForeignKey(p => p.UserId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(p => p.UserId).IsUnique();
    }
}

public sealed class OneTimePrekeyConfiguration : IEntityTypeConfiguration<OneTimePrekey>
{
    /// <summary>Referenced by <c>KeyService</c> to report duplicate key ids as a conflict.</summary>
    public const string UniqueKeyIdIndex = "ix_one_time_prekeys_bundle_id_key_id";

    private const string UnconsumedIndex = "ix_one_time_prekeys_unconsumed";

    public void Configure(EntityTypeBuilder<OneTimePrekey> builder)
    {
        builder.Property(o => o.PublicKey).HasMaxLength(ValidationLimits.PublicKeyMaxLength);

        builder.HasOne(o => o.Bundle)
            .WithMany(b => b.OneTimePrekeys)
            .HasForeignKey(o => o.BundleId)
            .OnDelete(DeleteBehavior.Cascade);

        // Explicit database names: the snake-case convention would otherwise rename them.
        builder.HasIndex(o => new { o.BundleId, o.KeyId }, UniqueKeyIdIndex)
            .IsUnique()
            .HasDatabaseName(UniqueKeyIdIndex);

        // Serves "next unconsumed key" lookups without touching consumed rows.
        builder.HasIndex(o => new { o.BundleId, o.KeyId }, UnconsumedIndex)
            .HasFilter("NOT is_consumed")
            .HasDatabaseName(UnconsumedIndex);
    }
}
