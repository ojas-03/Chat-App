using Orvyx.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Orvyx.Data.Configurations;

public sealed class BackupConfiguration : IEntityTypeConfiguration<Backup>, IEntityTypeConfiguration<BackupRecord>
{
    public void Configure(EntityTypeBuilder<Backup> builder)
    {
        builder.HasKey(b => b.UserId);
        builder.Property(b => b.KeyCheck).HasColumnType("bytea").IsRequired();

        builder.HasOne(b => b.User)
            .WithOne()
            .HasForeignKey<Backup>(b => b.UserId)
            .OnDelete(DeleteBehavior.Cascade);
    }

    public void Configure(EntityTypeBuilder<BackupRecord> builder)
    {
        builder.HasKey(r => r.Id);
        builder.Property(r => r.Ciphertext).HasColumnType("bytea").IsRequired();

        builder.HasOne(r => r.Backup)
            .WithMany()
            .HasForeignKey(r => r.UserId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(r => new { r.UserId, r.Id });
    }
}
