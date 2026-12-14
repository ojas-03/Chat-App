using Orvyx.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Orvyx.Data.Configurations;

public sealed class ResendRequestConfiguration : IEntityTypeConfiguration<ResendRequest>
{
    public void Configure(EntityTypeBuilder<ResendRequest> builder)
    {
        builder.HasKey(r => r.MessageId);

        builder.HasOne(r => r.Message)
            .WithOne()
            .HasForeignKey<ResendRequest>(r => r.MessageId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasOne(r => r.Requester)
            .WithMany()
            .HasForeignKey(r => r.RequesterId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasOne(r => r.Sender)
            .WithMany()
            .HasForeignKey(r => r.SenderId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(r => new { r.SenderId, r.UnavailableAt });
        builder.HasIndex(r => r.RequesterId);
    }
}
