namespace ChatApp.Models.Entities;

/// <summary>CreatedAt is stamped by <see cref="Data.TimestampsInterceptor"/> when the entity is inserted.</summary>
public interface IHasCreatedAt
{
    DateTime CreatedAt { get; set; }
}

/// <summary>UpdatedAt is stamped by <see cref="Data.TimestampsInterceptor"/> on insert and update.</summary>
public interface IHasUpdatedAt
{
    DateTime UpdatedAt { get; set; }
}
