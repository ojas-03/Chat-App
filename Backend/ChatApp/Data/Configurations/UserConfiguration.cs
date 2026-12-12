using ChatApp.Common;
using ChatApp.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace ChatApp.Data.Configurations;

public sealed class UserConfiguration : IEntityTypeConfiguration<User>
{
    public void Configure(EntityTypeBuilder<User> builder)
    {
        builder.Property(u => u.Email).HasMaxLength(ValidationLimits.EmailMaxLength);
        builder.Property(u => u.FullName).HasMaxLength(ValidationLimits.FullNameMaxLength);
        builder.Property(u => u.PasswordHash).HasMaxLength(100);
        builder.Property(u => u.ProfilePicUrl).HasMaxLength(ValidationLimits.UrlMaxLength);
        builder.Property(u => u.ProfilePicPublicId).HasMaxLength(255);

        builder.HasIndex(u => u.Email).IsUnique();

        // Trigram index so the user search (ILIKE '%term%') does not scan the whole table.
        builder.HasIndex(u => u.FullName)
            .HasMethod("gin")
            .HasOperators("gin_trgm_ops");
    }
}
